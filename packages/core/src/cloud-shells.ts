import { and, eq, inArray, ne } from 'drizzle-orm';
import { cloudShellSettings, cloudShells, nodes } from '@yoal/db';
import {
	CLOUD_SHELL_CAPABILITY,
	CLOUD_SHELL_RESIZE_CAPABILITY,
	cloudShellDefaultSettings,
	cloudShellSettingsInputSchema,
	cloudShellSettingsSchema,
	type CloudShellNodeOption,
	type CloudShellProgress,
	type CloudShellSettings,
	CLOUD_SHELL_HOME,
	CLOUD_SHELL_ID_PREFIX,
	CLOUD_SHELL_IMAGE_REPOSITORY,
	cloudShellLimits,
	orgNetworkName,
	type CloudShellState,
	type CloudShellStatus,
	type CloudShellView,
	type Principal,
	type WorkloadActivation,
	type WorkloadDesired,
	type WorkloadStatus,
} from '@yoal/contracts';
import { nodeHasCapability } from './capability-gate.ts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { newId, sha256Hex } from './util.ts';

type CloudShellRow = typeof cloudShells.$inferSelect;
type NodeRow = typeof nodes.$inferSelect;

/** Shell states that are in the node's desired state. */
const ACTIVE: CloudShellStatus[] = ['starting', 'running'];

/** Nominal container port: a cloud shell is a worker, so nothing is published or probed. */
const SHELL_PORT = 8080;

/** Disk a node keeps free beyond a shell's home disk (its sparse image can fill up to its size). */
const DISK_HEADROOM_MB = 1024;

const MIB = 1024 * 1024;

/**
 * A node that fetched a shell's activation this long ago and says it runs is believed even
 * before it reports converging (a stuck Caddy reload, say, holds its converged version back).
 */
const RUNNING_TRUST_MS = 2 * 60_000;

/**
 * What the control plane has seen of one start, for the progress the dashboard shows and to tell
 * this start's container from the last one's. Kept in memory: after a restart of the control
 * plane a start has no record, its progress is a best guess and any `running` report counts.
 */
interface StartRecord {
	/** The shell's generation this start made. */
	generation: number;
	/** The first desired-state version that carries this start. */
	version: number;
	/** When the node fetched this start's activation, i.e. began applying it. */
	pickedUpAt: number | null;
	/** The last container status the node reported after picking it up. */
	reported: WorkloadStatus | null;
	restarts: number;
}

function diskLabel(mb: number): string {
	return mb >= 1024 && mb % 1024 === 0 ? `${mb / 1024} GiB` : `${mb} MiB`;
}

/**
 * The shell's environment (D236, D467): where the control plane is, the CLI's key when the
 * person's role may mint one, and what the login greeting needs to say when the shell stops.
 *
 * The idle stop goes in as a duration, not a time: typing resets the idle timer, so the greeting
 * works out "stops at HH:MM if idle" from the moment it runs. The session limit is fixed at the
 * start, so it goes in as a Unix time. `YOAL_ACCESS_URL` is where a person without a key can ask
 * for more access. Every value changes only with a start (a new generation), so the activation
 * version needs nothing more.
 */
export function cloudShellEnv(input: {
	platformOrigin: string;
	contentDomain: string;
	token: string | null;
	idleMinutes: number | null;
	startedAt: number | null;
}): Record<string, string> {
	const origin = input.platformOrigin.replace(/\/+$/, '');
	const idleMinutes = input.idleMinutes ?? Math.round(cloudShellLimits.idleMs / 60_000);
	return {
		YOAL_URL: origin,
		YOAL_CONTENT_DOMAIN: input.contentDomain,
		YOAL_CLOUD_SHELL: '1',
		YOAL_ACCESS_URL: `${origin}/settings/access/requests`,
		YOAL_SHELL_IDLE_STOP_MINUTES: String(idleMinutes),
		...(input.startedAt !== null
			? { YOAL_SHELL_SESSION_ENDS_AT: String(Math.floor((input.startedAt + cloudShellLimits.maxSessionMs) / 1000)) }
			: {}),
		...(input.token ? { YOAL_TOKEN: input.token } : {}),
	};
}

/** What the console token for a cloud shell names (D236 on top of D127). */
export interface CloudShellConsoleTarget {
	shellId: string;
	nodeId: string;
	orgId: string;
	userId: string;
}

/**
 * Cloud shell (D236, docs/CLOUD-SHELL.md). Each person gets one shell per org: a `csh_…`
 * container workload on a compute node, with the `yoal` CLI signed in through a short-lived
 * access key and a 1 GiB ext4 home disk that the helper keeps on that node.
 *
 * Starting puts the workload in the node's desired state; stopping takes it out again (the disk
 * stays). The maintenance sweep stops a shell nobody has used for `idleMs`, or that has run for
 * `maxSessionMs`, and revokes its key. A reset hands the disk to the node to delete
 * (`cloudShellPurges`); the row goes once the node reports it gone.
 */
export class CloudShellService {
	/** Starts in flight on this control plane, by shell id (see `StartRecord`). */
	private readonly starts = new Map<string, StartRecord>();

	constructor(private readonly ctx: CoreContext) {}

	enabled(): boolean {
		return featureEnabled(this.ctx.config, 'CLOUD_SHELL');
	}

	isShellId(id: string): boolean {
		return id.startsWith(CLOUD_SHELL_ID_PREFIX);
	}

	/** The image every shell runs: the operator's override, else this release's published tag. */
	image(): string {
		if (this.ctx.config.cloudShellImage) return this.ctx.config.cloudShellImage;
		const version = this.ctx.config.desiredAgentVersion;
		const tag = version && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version) ? version.replace(/\+/g, '-') : 'latest';
		return `${CLOUD_SHELL_IMAGE_REPOSITORY}:${tag}`;
	}

	// --- people ---------------------------------------------------------------------------

	/** The caller's own shell and the limits it runs with. */
	state(principal: Principal): CloudShellState {
		this.requireUse(principal);
		const row = this.current(principal);
		return {
			enabled: this.enabled(),
			shell: row ? this.view(row) : null,
			settings: this.settings(principal),
			nodes: this.nodeOptions(),
			limits: {
				diskMb: cloudShellLimits.diskMb,
				memoryMb: cloudShellLimits.memoryMb,
				idleMinutes: Math.round(cloudShellLimits.idleMs / 60_000),
				minDiskMb: cloudShellLimits.minDiskMb,
				maxDiskMb: cloudShellLimits.maxDiskMb,
				minMemoryMb: cloudShellLimits.minMemoryMb,
				maxMemoryMb: cloudShellLimits.maxMemoryMb,
				maxCpus: cloudShellLimits.maxCpus,
				minIdleMinutes: cloudShellLimits.minIdleMinutes,
				maxIdleMinutes: cloudShellLimits.maxIdleMinutes,
				maxSessionHours: Math.round(cloudShellLimits.maxSessionMs / 3_600_000),
			},
		};
	}

	/** The caller's saved choices, or the defaults before they save any. */
	settings(principal: Principal): CloudShellSettings {
		return this.settingsFor(principal.orgId, principal.userId);
	}

	/**
	 * Save some of the caller's choices. Memory, CPUs and the idle stop apply at the next start; a
	 * bigger disk grows at the next start; a smaller disk or another node applies to the next new
	 * shell, after a reset, because the files are on that disk on that node (`pending` says so).
	 */
	updateSettings(principal: Principal, input: unknown): CloudShellSettings {
		this.requireUse(principal);
		this.requirePerson(principal);
		const parsed = cloudShellSettingsInputSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError(parsed.error.issues.map((issue) => issue.message).join('; '));
		const next = cloudShellSettingsSchema.parse({ ...this.settings(principal), ...parsed.data });
		if (next.nodeId !== null) {
			const node = this.node(next.nodeId);
			if (!node) throw new ValidationError('That node does not exist.');
			if (!this.ctx.nodes.view(node).roles.includes('compute'))
				throw new ValidationError(`${node.name} is not a compute node, so it cannot run a cloud shell.`);
			if (!nodeHasCapability(node, CLOUD_SHELL_CAPABILITY))
				throw new ValidationError(`${node.name} runs an agent without the cloud shell. Update the node first.`);
		}
		const now = this.ctx.now();
		this.ctx.db
			.insert(cloudShellSettings)
			.values({ orgId: principal.orgId, userId: principal.userId, ...next, updatedAt: now })
			.onConflictDoUpdate({
				target: [cloudShellSettings.orgId, cloudShellSettings.userId],
				set: { ...next, updatedAt: now },
			})
			.run();
		this.ctx.audit.record({
			principal,
			action: 'cloud_shell.settings',
			resource: 'cloud_shell',
			resourceId: this.current(principal)?.id ?? 'none',
			args: { ...next, node: next.nodeId ? (this.node(next.nodeId)?.name ?? null) : null },
			result: 'ok',
		});
		return next;
	}

	/** Compute nodes that run cloud shells, with what is free on each, for the node picker. */
	nodeOptions(): CloudShellNodeOption[] {
		const counts = this.shellCounts();
		const activeMem = this.activeShellMemoryByNode();
		const capacity = new Map(this.ctx.workloads.capacityInternal().map((item) => [item.nodeId, item]));
		return this.ctx.db
			.select()
			.from(nodes)
			.all()
			.filter((node) => this.ctx.nodes.view(node).roles.includes('compute'))
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((node) => {
				const room = capacity.get(node.id);
				const diskFreeMb =
					room?.diskFreeBytes == null
						? null
						: Math.max(0, Math.floor((room.diskFreeBytes - room.reservedDiskBytes) / MIB));
				return {
					id: node.id,
					name: node.name,
					online: node.status === 'online',
					unavailable: !nodeHasCapability(node, CLOUD_SHELL_CAPABILITY)
						? 'Runs an agent without the cloud shell'
						: node.status !== 'online'
							? `The node is ${node.status}`
							: null,
					shells: counts.get(node.id) ?? 0,
					diskFreeMb,
					memoryFreeMb: room ? room.freeMemoryMb - (activeMem.get(node.id) ?? 0) : 0,
					canGrowDisk: nodeHasCapability(node, CLOUD_SHELL_RESIZE_CAPABILITY),
				};
			});
	}

	/**
	 * Start (or keep) the caller's shell. The first start picks a compute node and that node keeps
	 * the disk from then on: the shell can only run where its files are.
	 */
	start(principal: Principal): CloudShellView {
		this.requireEnabled();
		this.requireUse(principal);
		this.requirePerson(principal);
		let row = this.current(principal);
		if (row && ACTIVE.includes(row.status)) {
			this.touch(principal);
			return this.view(row);
		}
		const settings = this.settings(principal);

		let node = row?.nodeId ? this.node(row.nodeId) : undefined;
		if (row && !node) {
			// The node (and the disk with it) was removed from the install: start over elsewhere.
			this.ctx.db.delete(cloudShells).where(eq(cloudShells.id, row.id)).run();
			row = undefined;
		}
		if (row && node) {
			if (node.status === 'offline')
				throw new ConflictError(
					`The node holding your cloud shell's disk (${node.name}) is offline. Wait for it to come back, or reset the shell to start a new one on another node (the files on the old disk are lost).`,
				);
			if (!nodeHasCapability(node, CLOUD_SHELL_CAPABILITY))
				throw new ConflictError(`Node ${node.name} runs an agent without the cloud shell. Update the node first.`);
		}
		let diskMb: number;
		if (!row) {
			node = settings.nodeId ? this.chosenNode(settings.nodeId) : this.pickNode(settings);
			this.requireRoom(node, settings.diskMb, settings.memoryMb, null);
			diskMb = settings.diskMb;
			const now = this.ctx.now();
			const id = newId(CLOUD_SHELL_ID_PREFIX);
			try {
				this.ctx.db
					.insert(cloudShells)
					.values({
						id,
						orgId: principal.orgId,
						userId: principal.userId,
						nodeId: node.id,
						status: 'stopped',
						diskMb,
						createdAt: now,
						updatedAt: now,
					})
					.run();
			} catch (error) {
				// A second tab's start won the one-shell-per-person index (0137): use its shell.
				const winner = this.current(principal);
				if (!winner) throw error;
				return this.view(winner);
			}
			row = this.row(id)!;
		} else {
			// The disk is on its node; it can grow there (when the node knows how), never shrink.
			const grow = settings.diskMb > row.diskMb && nodeHasCapability(node!, CLOUD_SHELL_RESIZE_CAPABILITY);
			diskMb = grow ? settings.diskMb : row.diskMb;
			this.requireRoom(node!, diskMb - row.diskMb, settings.memoryMb, row.id);
		}

		const key = this.mintKey(principal);
		const now = this.ctx.now();
		this.ctx.db
			.update(cloudShells)
			.set({
				status: 'starting',
				generation: row.generation + 1,
				startedAt: now,
				lastActiveAt: now,
				accessKeyId: key?.id ?? null,
				accessKeySealed: key ? this.ctx.secrets.seal(principal.orgId, key.value) : null,
				message: null,
				diskMb,
				memoryMb: settings.memoryMb,
				cpus: settings.cpus,
				idleMinutes: settings.idleMinutes,
				updatedAt: now,
			})
			.where(eq(cloudShells.id, row.id))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'cloud_shell.start',
			resource: 'cloud_shell',
			resourceId: row.id,
			args: {
				node: node!.name,
				cliSignedIn: Boolean(key),
				diskMb,
				memoryMb: settings.memoryMb,
				cpus: settings.cpus,
				idleMinutes: settings.idleMinutes,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		this.starts.set(row.id, {
			generation: row.generation + 1,
			version: this.ctx.projects.stateVersion(),
			pickedUpAt: null,
			reported: null,
			restarts: 0,
		});
		return this.view(this.row(row.id)!);
	}

	/** Stop the caller's shell. Its disk stays on the node for the next start. */
	stop(principal: Principal): CloudShellView | null {
		this.requireUse(principal);
		const row = this.current(principal);
		if (!row) return null;
		if (ACTIVE.includes(row.status)) this.stopRow(row, principal, 'stopped');
		return this.view(this.row(row.id)!);
	}

	/**
	 * Throw the caller's shell away: stop it and have its node delete the disk. The next start
	 * makes a new shell with an empty home, possibly on another node.
	 */
	reset(principal: Principal): { reset: boolean } {
		this.requireUse(principal);
		this.requirePerson(principal);
		const row = this.current(principal);
		if (!row) return { reset: false };
		if (ACTIVE.includes(row.status)) this.stopRow(row, principal, 'reset');
		const node = row.nodeId ? this.node(row.nodeId) : undefined;
		if (!node) this.ctx.db.delete(cloudShells).where(eq(cloudShells.id, row.id)).run();
		else
			this.ctx.db
				.update(cloudShells)
				.set({ status: 'deleting', updatedAt: this.ctx.now() })
				.where(eq(cloudShells.id, row.id))
				.run();
		this.ctx.audit.record({
			principal,
			action: 'cloud_shell.reset',
			resource: 'cloud_shell',
			resourceId: row.id,
			args: { node: node?.name ?? null },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return { reset: true };
	}

	/** Note activity (opening, typing, reading output); written at most every `touchEveryMs`. */
	touch(principal: Principal): void {
		const row = this.current(principal);
		if (!row || !ACTIVE.includes(row.status)) return;
		const now = this.ctx.now();
		if (row.lastActiveAt !== null && now - row.lastActiveAt < cloudShellLimits.touchEveryMs) return;
		this.ctx.db.update(cloudShells).set({ lastActiveAt: now }).where(eq(cloudShells.id, row.id)).run();
	}

	/** Shell opens and closes and file transfers (D468); keystrokes never reach the audit log. */
	record(
		principal: Principal,
		op: 'exec.open' | 'exec.close' | 'files.read' | 'files.download' | 'files.upload',
		args: Record<string, unknown> = {},
		result: 'ok' | 'error' = 'ok',
		error?: string,
	): void {
		const row = this.current(principal);
		this.ctx.audit.record({
			principal,
			action: `cloud_shell.${op}`,
			resource: 'cloud_shell',
			resourceId: row?.id ?? 'none',
			args: 'path' in args ? { ...args, path: String(args.path).slice(0, 500) } : args,
			result,
			...(error ? { error } : {}),
		});
	}

	/** The running shell a console call for this person may reach, or a refusal that says why. */
	consoleTarget(principal: Principal): CloudShellConsoleTarget {
		this.requireEnabled();
		this.requireUse(principal);
		this.requirePerson(principal);
		const row = this.current(principal);
		if (!row || !ACTIVE.includes(row.status) || !row.nodeId)
			throw new ConflictError('Your cloud shell is not running. Start it first.');
		this.touch(principal);
		return { shellId: row.id, nodeId: row.nodeId, orgId: row.orgId, userId: row.userId };
	}

	/** The node's side of a console token: the shell must still be the person's and run here. */
	verifyConsoleTarget(nodeId: string, target: { shellId: string; orgId: string; userId: string }): void {
		if (!this.enabled()) throw new ConflictError('The cloud shell is disabled on this control plane.');
		const row = this.row(target.shellId);
		if (!row || row.orgId !== target.orgId || row.userId !== target.userId) throw new NotFoundError('Cloud shell');
		if (!ACTIVE.includes(row.status) || row.nodeId !== nodeId)
			throw new ConflictError('That cloud shell is no longer running on this node.');
	}

	// --- maintenance ----------------------------------------------------------------------

	/**
	 * Stop shells that went idle or ran too long, all of them while the feature is off, and drop
	 * reset shells whose node no longer exists. Runs from the maintenance loop.
	 */
	sweep(): { stopped: number } {
		const now = this.ctx.now();
		let stopped = 0;
		const enabled = this.enabled();
		for (const row of this.ctx.db.select().from(cloudShells).where(inArray(cloudShells.status, ACTIVE)).all()) {
			if (enabled && row.status === 'starting' && now - (row.startedAt ?? now) >= cloudShellLimits.startTimeoutMs) {
				const node = row.nodeId ? this.node(row.nodeId) : undefined;
				this.stopRow(
					row,
					buildSystemPrincipal('system:cloud-shell', row.orgId),
					'start failed',
					`${node?.name ?? 'Its node'} did not start your cloud shell within ${cloudShellLimits.startTimeoutMs / 60_000} minutes${node && node.status !== 'online' ? ` (the node is ${node.status})` : ''}. Try starting it again; if it keeps failing, an operator can read \`journalctl -u yoal-workload-${row.id}\` on that node.`,
				);
				stopped += 1;
				continue;
			}
			const idle = now - (row.lastActiveAt ?? row.startedAt ?? now) >= this.idleMs(row);
			const expired = now - (row.startedAt ?? now) >= cloudShellLimits.maxSessionMs;
			if (enabled && !idle && !expired) continue;
			const reason = !enabled ? 'disabled' : expired ? 'session limit' : 'idle';
			this.stopRow(row, buildSystemPrincipal('system:cloud-shell', row.orgId), reason);
			stopped += 1;
		}
		for (const row of this.ctx.db.select().from(cloudShells).where(eq(cloudShells.status, 'deleting')).all())
			if (!row.nodeId || !this.node(row.nodeId)) this.ctx.db.delete(cloudShells).where(eq(cloudShells.id, row.id)).run();
		return { stopped };
	}

	// --- nodes ----------------------------------------------------------------------------

	/** Running shells on this node, as container workloads with the `cloudShell` profile. */
	desiredForNode(nodeId: string): WorkloadDesired[] {
		if (!this.enabled()) return [];
		const node = this.node(nodeId);
		if (!node || !nodeHasCapability(node, CLOUD_SHELL_CAPABILITY)) return [];
		const isolated = featureEnabled(this.ctx.config, 'ORG_NETWORKS');
		return this.ctx.db
			.select()
			.from(cloudShells)
			.where(and(eq(cloudShells.nodeId, nodeId), inArray(cloudShells.status, ACTIVE)))
			.all()
			// A suspended org's shells stop (docs/ORGANISATIONS.md O10); their home disks stay.
			.filter((row) => this.ctx.orgs.isActive(row.orgId))
			.sort((a, b) => a.id.localeCompare(b.id))
			.map((row) => ({
				id: row.id,
				projectId: row.id,
				projectSlug: 'cloud-shell',
				deploymentId: row.id,
				// Same network rule as apps: the org's own network while ORG_NETWORKS is on.
				...(isolated ? { orgId: row.orgId, networkName: orgNetworkName(row.orgId) } : {}),
				runtime: 'container',
				status: 'running',
				release: null,
				image: this.image(),
				upstream: `127.0.0.1:${SHELL_PORT}`,
				memoryMb: row.memoryMb ?? cloudShellLimits.memoryMb,
				cpus: row.cpus ?? cloudShellLimits.cpus,
				port: SHELL_PORT,
				healthPath: '/',
				socketActivation: false,
				activationVersion: this.activationVersion(row),
				env: {},
				secrets: [],
				dataSizeMb: null,
				ingress: 'none',
				cloudShell: { diskMb: row.diskMb },
			}));
	}

	/**
	 * An org purge (docs/ORGANISATIONS.md O9): stop every shell in the org and have its node delete
	 * the home disk. A shell whose node is gone is removed at once. Returns how many were reset.
	 */
	resetForOrg(orgId: string): number {
		const system = buildSystemPrincipal('system:cloud-shell', orgId);
		const rows = this.ctx.db
			.select()
			.from(cloudShells)
			.where(and(eq(cloudShells.orgId, orgId), ne(cloudShells.status, 'deleting')))
			.all() as CloudShellRow[];
		for (const row of rows) {
			if (ACTIVE.includes(row.status)) this.stopRow(row, system, 'reset');
			const node = row.nodeId ? this.node(row.nodeId) : undefined;
			if (!node) this.ctx.db.delete(cloudShells).where(eq(cloudShells.id, row.id)).run();
			else
				this.ctx.db
					.update(cloudShells)
					.set({ status: 'deleting', updatedAt: this.ctx.now() })
					.where(eq(cloudShells.id, row.id))
					.run();
		}
		if (rows.length > 0) this.ctx.projects.bump(orgId);
		return rows.length;
	}

	/** Reset shells whose disk this node must delete, then report in `purgedCloudShells`. */
	purgesForNode(nodeId: string): string[] {
		const node = this.node(nodeId);
		if (!node || !nodeHasCapability(node, CLOUD_SHELL_CAPABILITY)) return [];
		return this.ctx.db
			.select({ id: cloudShells.id })
			.from(cloudShells)
			.where(and(eq(cloudShells.nodeId, nodeId), eq(cloudShells.status, 'deleting')))
			.all()
			.map((row) => row.id)
			.sort();
	}

	applyPurged(nodeId: string, ids: readonly string[]): void {
		const shells = ids.filter((id) => this.isShellId(id));
		if (shells.length === 0) return;
		this.ctx.db
			.delete(cloudShells)
			.where(and(eq(cloudShells.nodeId, nodeId), eq(cloudShells.status, 'deleting'), inArray(cloudShells.id, shells)))
			.run();
	}

	/**
	 * A starting shell is running once its node says its container is. One whose container failed,
	 * or keeps exiting (an image that cannot be pulled, say), is stopped with the reason, instead
	 * of saying "starting" until the idle timer gives up on it.
	 *
	 * Reports about the previous container do not count: until the node has fetched this start's
	 * activation, or converged to a desired state that carries it, a `running` or `failed` report
	 * can be the last run's (a restart, or "Try again" right after a failure).
	 */
	applyHeartbeat(
		nodeId: string,
		reports: Array<{ id: string; status: string; restarts?: number }>,
		actualStateVersion?: number,
	): void {
		const now = this.ctx.now();
		for (const report of reports) {
			if (!this.isShellId(report.id)) continue;
			const row = this.row(report.id);
			if (!row || row.nodeId !== nodeId || row.status !== 'starting') continue;
			const start = this.startRecord(row);
			const restarts = report.restarts ?? 0;
			if (start && start.pickedUpAt !== null) {
				start.reported = report.status as WorkloadStatus;
				start.restarts = restarts;
			}
			if (report.status === 'running') {
				const current =
					!start ||
					actualStateVersion === undefined ||
					actualStateVersion >= start.version ||
					(start.pickedUpAt !== null && now - start.pickedUpAt >= RUNNING_TRUST_MS);
				if (!current) continue;
				this.ctx.db
					.update(cloudShells)
					.set({ status: 'running', updatedAt: now })
					.where(and(eq(cloudShells.id, report.id), eq(cloudShells.nodeId, nodeId), eq(cloudShells.status, 'starting')))
					.run();
				this.starts.delete(row.id);
				continue;
			}
			if (report.status !== 'failed' && restarts < cloudShellLimits.startRestartLimit) continue;
			if (start && start.pickedUpAt === null) continue;
			const node = this.node(nodeId);
			this.stopRow(
				row,
				buildSystemPrincipal('system:cloud-shell', row.orgId),
				'start failed',
				`${node?.name ?? 'The node'} could not start your cloud shell: its container ${report.status === 'failed' ? 'failed to start' : `exited ${restarts} times in a row`}. The usual cause is that the node cannot pull the image ${this.image()}. An operator can read \`journalctl -u yoal-workload-${row.id}\` on that node.`,
			);
		}
	}

	/** Nodes with a running shell, for the console gateway routes. */
	nodesWithShells(): Set<string> {
		if (!this.enabled()) return new Set();
		const out = new Set<string>();
		for (const row of this.ctx.db.select({ nodeId: cloudShells.nodeId }).from(cloudShells).where(inArray(cloudShells.status, ACTIVE)).all())
			if (row.nodeId) out.add(row.nodeId);
		return out;
	}

	/**
	 * The shell's environment, fetched by its node: where the control plane is and the CLI's key.
	 * The key never travels in desired state.
	 */
	activation(nodeId: string, id: string): WorkloadActivation {
		const row = this.row(id);
		if (!row || !ACTIVE.includes(row.status)) throw new NotFoundError('Cloud shell');
		if (row.nodeId !== nodeId) throw new CoreError('forbidden', 'This cloud shell is placed on another node.', 403);
		const start = this.startRecord(row);
		if (start && start.pickedUpAt === null) start.pickedUpAt = this.ctx.now();
		const token = row.accessKeySealed ? this.ctx.secrets.open(row.orgId, row.accessKeySealed) : null;
		return {
			workloadId: id,
			activationVersion: this.activationVersion(row),
			env: cloudShellEnv({
				platformOrigin: this.ctx.config.platformOrigin,
				contentDomain: this.ctx.config.contentDomain,
				token,
				idleMinutes: row.idleMinutes,
				startedAt: row.startedAt,
			}),
			files: {},
		};
	}

	// --- internals ------------------------------------------------------------------------

	private stopRow(row: CloudShellRow, actor: Principal, reason: string, message: string | null = null): void {
		if (row.accessKeyId) {
			try {
				this.ctx.accessKeys.revokeManaged(
					actor.kind === 'system' ? actor : buildSystemPrincipal('system:cloud-shell', row.orgId),
					row.accessKeyId,
					`cloud shell ${reason}`,
				);
			} catch (error) {
				// The key expires on its own; a failed revoke must not keep the shell running.
				console.error('[cloud-shell] revoking the CLI key failed:', error);
			}
		}
		this.ctx.db
			.update(cloudShells)
			.set({ status: 'stopped', accessKeyId: null, accessKeySealed: null, message, updatedAt: this.ctx.now() })
			.where(eq(cloudShells.id, row.id))
			.run();
		this.starts.delete(row.id);
		this.ctx.audit.record({
			principal: actor,
			action: 'cloud_shell.stop',
			resource: 'cloud_shell',
			resourceId: row.id,
			args: { reason, userId: row.userId, ...(message ? { message } : {}) },
			result: message ? 'error' : 'ok',
			...(message ? { error: message } : {}),
		});
		this.ctx.projects.bump(row.orgId);
	}

	/**
	 * A key for the shell's CLI, only when the person's role may create access keys: the shell
	 * never hands out a credential the person could not have minted themselves.
	 */
	private mintKey(principal: Principal): { id: string; value: string } | null {
		if (!principal.permissions.has('accessKey:create')) return null;
		const created = this.ctx.accessKeys.create(principal, {
			name: 'Cloud shell',
			expiresInSeconds: cloudShellLimits.keyTtlSeconds,
		});
		return { id: created.accessKey.id, value: created.key };
	}

	/** Shells (not being deleted) whose disk is on each node. */
	private shellCounts(): Map<string, number> {
		const counts = new Map<string, number>();
		for (const row of this.ctx.db.select({ nodeId: cloudShells.nodeId }).from(cloudShells).where(ne(cloudShells.status, 'deleting')).all())
			if (row.nodeId) counts.set(row.nodeId, (counts.get(row.nodeId) ?? 0) + 1);
		return counts;
	}

	/** Total memory (MiB) reserved by active cloud shells per node, in one query. */
	private activeShellMemoryByNode(except: string | null = null): Map<string, number> {
		const byNode = new Map<string, number>();
		for (const row of this.ctx.db
			.select({ id: cloudShells.id, nodeId: cloudShells.nodeId, memoryMb: cloudShells.memoryMb })
			.from(cloudShells)
			.where(inArray(cloudShells.status, ACTIVE))
			.all()) {
			if (!row.nodeId || row.id === except) continue;
			byNode.set(row.nodeId, (byNode.get(row.nodeId) ?? 0) + (row.memoryMb ?? cloudShellLimits.memoryMb));
		}
		return byNode;
	}

	/** Refuse a start the node has no room for: disk to grow into, or memory in its slice. */
	private requireRoom(node: NodeRow, diskGrowthMb: number, memoryMb: number, except: string | null): void {
		const room = this.ctx.workloads.capacityInternal().find((item) => item.nodeId === node.id);
		const diskFreeMb =
			room?.diskFreeBytes == null
				? null
				: Math.max(0, Math.floor((room.diskFreeBytes - room.reservedDiskBytes) / MIB));
		if (diskGrowthMb > 0 && diskFreeMb != null && diskFreeMb - DISK_HEADROOM_MB < diskGrowthMb)
			throw new ConflictError(
				`${node.name} has ${diskLabel(diskFreeMb)} of disk free, not enough for ${diskLabel(diskGrowthMb)} more home disk and ${diskLabel(DISK_HEADROOM_MB)} to spare. Choose a smaller disk${except ? '' : ' or another node'} in the cloud shell settings.`,
			);
		const shellsMem = this.activeShellMemoryByNode(except).get(node.id) ?? 0;
		const free = room ? room.freeMemoryMb - shellsMem : 0;
		if (memoryMb > free)
			throw new ConflictError(
				`${node.name} has ${Math.max(0, free)} MiB of workload memory free, less than the ${memoryMb} MiB your cloud shell asks for. Choose less memory${except ? '' : ' or another node'} in the cloud shell settings.`,
			);
	}

	/** The node a person chose for a new shell: it must be able to take one now. */
	private chosenNode(nodeId: string): NodeRow {
		const node = this.node(nodeId);
		if (!node) throw new ConflictError('The node chosen in your cloud shell settings no longer exists. Choose another, or Automatic.');
		const option = this.nodeOptions().find((item) => item.id === node.id);
		if (!option) throw new ConflictError(`${node.name} is not a compute node. Choose another node, or Automatic.`);
		if (option.unavailable)
			throw new ConflictError(`Your cloud shell settings choose ${node.name}: ${option.unavailable.toLowerCase()}. Choose another node, or Automatic.`);
		return node;
	}

	/** An online compute node with the capability and room for these settings, fewest shells first. */
	private pickNode(settings: CloudShellSettings): NodeRow {
		const options = this.nodeOptions().filter((item) => item.unavailable === null);
		const fits = options.filter(
			(item) =>
				item.memoryFreeMb >= settings.memoryMb &&
				(item.diskFreeMb === null || item.diskFreeMb - DISK_HEADROOM_MB >= settings.diskMb),
		);
		const chosen = fits.sort((a, b) => a.shells - b.shells || a.name.localeCompare(b.name))[0];
		if (!chosen)
			throw new ConflictError(
				options.length === 0
					? 'No online compute node can run a cloud shell yet. Update a node to an agent that advertises "cloud-shell".'
					: `No node has room for a ${diskLabel(settings.diskMb)} disk and ${settings.memoryMb} MiB of memory. Choose smaller settings.`,
			);
		return this.node(chosen.id)!;
	}

	private settingsFor(orgId: string, userId: string): CloudShellSettings {
		const row = this.ctx.db
			.select()
			.from(cloudShellSettings)
			.where(and(eq(cloudShellSettings.orgId, orgId), eq(cloudShellSettings.userId, userId)))
			.get();
		if (!row) return { ...cloudShellDefaultSettings };
		return { nodeId: row.nodeId, diskMb: row.diskMb, memoryMb: row.memoryMb, cpus: row.cpus, idleMinutes: row.idleMinutes };
	}

	private idleMs(row: CloudShellRow): number {
		return row.idleMinutes ? row.idleMinutes * 60_000 : cloudShellLimits.idleMs;
	}

	/** Saved settings this shell does not have yet, and what it takes for them to apply. */
	private pending(row: CloudShellRow, node: NodeRow | undefined): CloudShellView['pending'] {
		const settings = this.settingsFor(row.orgId, row.userId);
		const out: CloudShellView['pending'] = [];
		const active = ACTIVE.includes(row.status);
		if (settings.nodeId && row.nodeId && settings.nodeId !== row.nodeId) {
			const target = this.node(settings.nodeId)?.name ?? 'the node you chose';
			out.push({
				message: `Your disk is on ${node?.name ?? 'its old node'}. Reset the shell to move to ${target}; the files on the old disk are deleted.`,
				needs: 'reset',
			});
		}
		if (settings.diskMb < row.diskMb)
			out.push({
				message: `Your disk is ${diskLabel(row.diskMb)}. A disk can grow but not shrink: reset the shell to start over with ${diskLabel(settings.diskMb)}.`,
				needs: 'reset',
			});
		else if (settings.diskMb > row.diskMb)
			out.push(
				node && !nodeHasCapability(node, CLOUD_SHELL_RESIZE_CAPABILITY)
					? {
							message: `Your disk grows to ${diskLabel(settings.diskMb)} once ${node.name} runs an agent that can grow disks.`,
							needs: 'node-update',
						}
					: {
							message: `Your disk grows to ${diskLabel(settings.diskMb)} ${active ? 'when you restart the shell' : 'at the next start'}.`,
							needs: active ? 'restart' : 'start',
						},
			);
		if (
			active &&
			((row.memoryMb ?? cloudShellLimits.memoryMb) !== settings.memoryMb ||
				(row.cpus ?? cloudShellLimits.cpus) !== settings.cpus ||
				(row.idleMinutes ?? cloudShellLimits.idleMs / 60_000) !== settings.idleMinutes)
		)
			out.push({ message: 'New memory, CPU and idle-stop settings apply when you restart the shell.', needs: 'restart' });
		return out;
	}

	private activationVersion(row: CloudShellRow): string {
		return sha256Hex(
			JSON.stringify({
				id: row.id,
				generation: row.generation,
				image: this.image(),
				key: row.accessKeyId,
				url: this.ctx.config.platformOrigin,
				content: this.ctx.config.contentDomain,
			}),
		);
	}

	private view(row: CloudShellRow): CloudShellView {
		const node = row.nodeId ? this.node(row.nodeId) : undefined;
		const active = ACTIVE.includes(row.status);
		const iso = (value: number | null) => (value === null ? null : new Date(value).toISOString());
		const stopsAt =
			active && row.startedAt !== null
				? Math.min((row.lastActiveAt ?? row.startedAt) + this.idleMs(row), row.startedAt + cloudShellLimits.maxSessionMs)
				: null;
		return {
			id: row.id,
			status: row.status,
			node: node ? { id: node.id, name: node.name, online: node.status === 'online' } : null,
			diskMb: row.diskMb,
			memoryMb: row.memoryMb ?? cloudShellLimits.memoryMb,
			cpus: row.cpus ?? cloudShellLimits.cpus,
			idleMinutes: row.idleMinutes ?? Math.round(cloudShellLimits.idleMs / 60_000),
			home: CLOUD_SHELL_HOME,
			image: this.image(),
			cliSignedIn: active && row.accessKeyId !== null,
			startedAt: active ? iso(row.startedAt) : null,
			lastActiveAt: iso(row.lastActiveAt),
			stopsAt: iso(stopsAt),
			message: row.message ?? null,
			pending: row.status === 'deleting' ? [] : this.pending(row, node),
			progress: row.status === 'starting' ? this.progress(row, node) : null,
			createdAt: new Date(row.createdAt).toISOString(),
		};
	}

	/** This start's record, when this control plane made it (not the last run's). */
	private startRecord(row: CloudShellRow): StartRecord | undefined {
		const start = this.starts.get(row.id);
		return start && start.generation === row.generation ? start : undefined;
	}

	/** How far a starting shell has got, from what its node has fetched and reported. */
	private progress(row: CloudShellRow, node: NodeRow | undefined): CloudShellProgress {
		const start = this.startRecord(row);
		const iso = (value: number | null | undefined) => (value == null ? null : new Date(value).toISOString());
		const booting =
			start?.pickedUpAt != null &&
			(start.restarts > 0 || (start.reported !== null && start.reported !== 'running'));
		return {
			stage: start && start.pickedUpAt === null ? 'queued' : booting ? 'booting' : 'preparing',
			pickedUpAt: iso(start?.pickedUpAt),
			nodeSeenAt: iso(node?.lastHeartbeatAt),
			restarts: start?.restarts ?? 0,
			restartLimit: cloudShellLimits.startRestartLimit,
		};
	}

	private current(principal: Principal): CloudShellRow | undefined {
		return this.ctx.db
			.select()
			.from(cloudShells)
			.where(
				and(eq(cloudShells.orgId, principal.orgId), eq(cloudShells.userId, principal.userId), ne(cloudShells.status, 'deleting')),
			)
			.get();
	}

	private row(id: string): CloudShellRow | undefined {
		return this.ctx.db.select().from(cloudShells).where(eq(cloudShells.id, id)).get();
	}

	private node(id: string): NodeRow | undefined {
		return this.ctx.db.select().from(nodes).where(eq(nodes.id, id)).get();
	}

	private requireEnabled(): void {
		if (!this.enabled()) throw new ConflictError('The cloud shell is disabled on this control plane.');
	}

	private requireUse(principal: Principal): void {
		this.ctx.iam.require(principal, 'cloudShell:use', { type: 'org' });
	}

	/** A shell runs as the person: only a signed-in person opens or resets one (D29, D127). */
	private requirePerson(principal: Principal): void {
		if (principal.kind !== 'user' || principal.credential !== 'session')
			throw new CoreError('forbidden', 'The cloud shell is opened from the dashboard by a signed-in person.', 403);
	}
}
