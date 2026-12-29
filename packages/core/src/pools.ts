import { randomBytes } from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, isNull, lt } from 'drizzle-orm';
import {
	appVolumes,
	brokerAttachments,
	brokers,
	databaseAttachments,
	databaseReplicas,
	databases,
	diskPoolBenches,
	diskPoolBranches,
	diskPoolMembers,
	diskPools,
	disks,
	nodes,
	storageAttachments,
	storageInstances,
	workloadReplicas,
	workloads,
} from '@yoal/db';
import {
	DEFAULT_POOL_TIERING,
	POOL_BENCH_PORT,
	POOL_CAPABILITY,
	POOL_ID_PREFIX,
	POOL_MOUNT_ROOT,
	POOL_PORT_MAX,
	POOL_PORT_MIN,
	externalWitnessPeerId,
	poolBenchResultSchema,
	poolCreateSchema,
	poolSourceKey,
	poolStatusSchema,
	poolTieringSchema,
	poolUpdateSchema,
	type PoolAgentState,
	type PoolBenchResult,
	type PoolBenchTask,
	type PoolBenchView,
	type PoolCreateInput,
	type PoolDesired,
	type PoolExternalWitness,
	type PoolExternalWitnessView,
	type PoolMemberInput,
	type PoolMemberView,
	type PoolOverview,
	type PoolState,
	type PoolStatus,
	type PoolTiering,
	type PoolUpdateInput,
	type PoolView,
	type PoolWitnessSetup,
	type Principal,
} from '@yoal/contracts';
import { nodeHasCapability } from './capability-gate.ts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, NotFoundError, ValidationError } from './errors.ts';
import { parseJson, randomToken } from './util.ts';

type PoolRow = typeof diskPools.$inferSelect;
type MemberRow = typeof diskPoolMembers.$inferSelect;
type NodeRow = typeof nodes.$inferSelect;
type DiskRow = typeof disks.$inferSelect;
type BenchRow = typeof diskPoolBenches.$inferSelect;

/** Sealed with the platform's key, like platform backup targets. */
const KEY_ORG = 'platform';
/** A member that has not reported for this long counts as silent. */
const STALE_MS = 2 * 60_000;
/** A speed test nobody finished fails after this long. */
const BENCH_TIMEOUT_MS = 10 * 60_000;
/** A create or update whose members have not all started its generation by now has stalled (D315). */
export const POOL_ROLLOUT_TIMEOUT_MS = 30 * 60_000;
/** The network test listener's window. */
const SERVE_SECONDS = 90;
/** Replica lag that raises an alert. */
const LAG_ALERT_OPS = 100_000;
const LAG_ALERT_MS = 5 * 60_000;

export interface PoolAlert {
	key: string;
	title: string;
	detail: string;
	severity: 'info' | 'warning' | 'critical';
	status?: 'firing' | 'resolved';
}

/**
 * Disk pools (docs/POOLFS.md §7, D268), behind the opt-in `DISK_POOLS` flag.
 *
 * A pool is a set of disks on one primary node, optionally mirrored to replica nodes (each with
 * its own disks) and tie-broken by a witness node. The control plane owns membership and renders
 * each member's part into desired state; the node's helper runs `yoal-pool` and the agent reports
 * its status. Once the primary reports the pool mounted, the pool is registered as an ordinary disk
 * on that node, so app volumes, databases and object storage can be placed on it through the usual
 * storage targets. The disks inside a pool stop being placement targets of their own.
 *
 * Safety rules the service enforces, because the daemon would follow them blindly:
* - the configured primary never changes (a replica resyncing from a new primary would drop the
*   files only the old one has); a disk leaves a member only after its daemon drained it;
 * - a disk is in at most one pool, is local and ready, and is never itself a pool;
 * - `sync` replicas only on a private network they share with the primary (Kieran's rule: sync on a
 *   shared private network, async across the WAN);
 * - a pool something is stored on cannot be deleted.
 */
export class PoolService {
	constructor(
		private readonly ctx: CoreContext,
		private readonly options: { version: string },
	) {}

	enabled(): boolean {
		return featureEnabled(this.ctx.config, 'DISK_POOLS');
	}

	// ---------------------------------------------------------------- reads

	overview(principal: Principal): PoolOverview {
		this.assertRead(principal);
		const nodeRows = this.ctx.db.select().from(nodes).all();
		const diskRows = this.ctx.db.select().from(disks).all();
		const branchIds = this.branchDiskIds();
		const poolDiskIds = new Set(this.rows().map((row) => row.diskId).filter((id): id is string => id !== null));
		return {
			enabled: this.enabled(),
			pools: this.rows().map((row) => this.view(row, nodeRows, diskRows)),
			candidates: nodeRows
				.sort((a, b) => a.name.localeCompare(b.name))
				.map((node) => ({
					nodeId: node.id,
					nodeName: node.name,
					capable: nodeHasCapability(node, POOL_CAPABILITY),
					privateNetwork: node.privateNetwork,
					disks: diskRows
						.filter(
							(disk) =>
								disk.nodeId === node.id &&
								disk.status === 'ready' &&
								!disk.remote &&
								!branchIds.has(disk.id) &&
								!poolDiskIds.has(disk.id) &&
								!disk.sourceKey.startsWith('pool:'),
						)
						.sort((a, b) => a.name.localeCompare(b.name))
						.map((disk) => ({ id: disk.id, name: disk.name, tier: disk.tier, sizeBytes: disk.sizeBytes, freeBytes: disk.freeBytes })),
				})),
		};
	}

	get(principal: Principal, id: string): PoolView {
		this.assertRead(principal);
		return this.view(this.requireRow(id));
	}

	/** Disk ids inside a pool; DiskService keeps them out of placement. */
	branchDiskIds(): Set<string> {
		return new Set(this.ctx.db.select({ diskId: diskPoolBranches.diskId }).from(diskPoolBranches).all().map((row) => row.diskId));
	}

	/** The pool a disk is a branch of, by name, or null. */
	poolOfBranch(diskId: string): string | null {
		const branch = this.ctx.db.select().from(diskPoolBranches).where(eq(diskPoolBranches.diskId, diskId)).get();
		return branch ? (this.byId(branch.poolId)?.name ?? null) : null;
	}

	/** The pool a disk row stands for (the mounted pool), by name, or null. */
	poolOfDisk(diskId: string): string | null {
		return this.ctx.db.select({ name: diskPools.name }).from(diskPools).where(eq(diskPools.diskId, diskId)).get()?.name ?? null;
	}

	/** Batch lookup of pool membership by disk id (branches and mounted pool disks). */
	poolNamesByDisk(): { byBranch: Map<string, string>; byDisk: Map<string, string> } {
		const byBranch = new Map<string, string>();
		for (const row of this.ctx.db
			.select({ diskId: diskPoolBranches.diskId, name: diskPools.name })
			.from(diskPoolBranches)
			.innerJoin(diskPools, eq(diskPools.id, diskPoolBranches.poolId))
			.all()) {
			byBranch.set(row.diskId, row.name);
		}
		const byDisk = new Map<string, string>();
		for (const row of this.ctx.db
			.select({ diskId: diskPools.diskId, name: diskPools.name })
			.from(diskPools)
			.where(isNotNull(diskPools.diskId))
			.all()) {
			if (row.diskId) byDisk.set(row.diskId, row.name);
		}
		return { byBranch, byDisk };
	}

	// ---------------------------------------------------------------- writes

	create(principal: Principal, raw: PoolCreateInput): PoolView {
		this.assertWrite(principal);
		this.assertEnabled();
		const input = parseInput(poolCreateSchema, raw);
		assertWatermarks(input.tiering);
		if (this.ctx.db.select().from(diskPools).where(eq(diskPools.name, input.name)).get())
			throw new ConflictError(`A pool named "${input.name}" already exists.`);
		const plan = this.validateMembers(input.members, null);
		this.assertWitness(input.externalWitness, plan);
		const port = this.freePort();
		const id = `${POOL_ID_PREFIX}${randomBytes(12).toString('hex')}`;
		const now = this.ctx.now();
		this.ctx.db.transaction(() => {
			this.ctx.db
				.insert(diskPools)
				.values({
					id,
					name: input.name,
					tier: input.tier,
					state: 'pending',
					version: this.options.version,
					generation: 1,
					tieringJson: JSON.stringify(input.tiering),
					minFreeGb: input.minFreeGb,
					port,
					tokenSealed: this.ctx.secrets.seal(KEY_ORG, randomToken(32)),
					witnessName: input.externalWitness?.name ?? null,
					witnessHost: input.externalWitness?.host ?? null,
					createdBy: principal.userId ?? 'system',
					createdAt: now,
					updatedAt: now,
				})
				.run();
			this.writeMembers(id, plan);
		});
		this.ctx.audit.record({
			principal,
			action: 'storage.pool.create',
			resource: 'disk-pool',
			resourceId: id,
			args: { name: input.name, members: plan.map((member) => ({ node: member.node.name, role: member.role, disks: member.disks.length })) },
			result: 'ok',
		});
		// Starting the daemons is node work: an activity until every member runs it (D315).
		this.ctx.inbox?.activities.track({
			source: 'pool',
			sourceId: `create:${id}`,
			kind: 'pool.create',
			title: `Create disk pool ${input.name}`,
			orgId: null,
			visibility: 'platform',
			status: 'running',
			message: plan.length === 1 ? `Starting on ${plan[0]!.node.name}…` : `Starting on ${plan.length} nodes…`,
			progress: { done: 0, total: plan.length },
			subject: { kind: 'pool', id, label: input.name },
			actor: poolActor(principal),
			href: '/settings/storage',
		});
		this.ctx.nodes.bump();
		return this.view(this.requireRow(id));
	}

	update(principal: Principal, id: string, raw: PoolUpdateInput): PoolView {
		this.assertWrite(principal);
		this.assertEnabled();
		const input = parseInput(poolUpdateSchema, raw);
		if (input.tiering) assertWatermarks(input.tiering);
		const row = this.requireRow(id);
		if (row.state === 'removing') throw new ConflictError(`Pool "${row.name}" is being removed.`);
		const changes: Partial<typeof diskPools.$inferInsert> = { updatedAt: this.ctx.now() };
		let restart = false;
		let plan: MemberPlan[] | null = null;
		if (input.tier !== undefined && input.tier !== row.tier) {
			changes.tier = input.tier;
			if (row.diskId) this.ctx.disks.setPoolTier(row.diskId, input.tier);
		}
		// Only real changes restart the daemons: an edit that resends the same values is a no-op.
		if (input.tiering !== undefined && JSON.stringify(input.tiering) !== JSON.stringify(tieringOf(row))) {
			changes.tieringJson = JSON.stringify(input.tiering);
			restart = true;
		}
		if (input.minFreeGb !== undefined && input.minFreeGb !== row.minFreeGb) {
			changes.minFreeGb = input.minFreeGb;
			restart = true;
		}
		if (input.upgrade) {
			if (compareVersions(this.options.version, row.version) <= 0)
				throw new ConflictError(`Pool "${row.name}" already runs yoal-pool ${row.version}.`);
			changes.version = this.options.version;
			restart = true;
		}
		if (input.members !== undefined) {
			plan = this.validateMembers(input.members, row);
			if (planKey(plan) !== this.membersKey(row.id)) restart = true;
			else plan = null;
		}
		if (input.externalWitness !== undefined) {
			const next = input.externalWitness;
			const same = next ? next.name === row.witnessName && next.host === row.witnessHost : row.witnessName === null;
			if (!same) {
				changes.witnessName = next?.name ?? null;
				changes.witnessHost = next?.host ?? null;
				restart = true;
			}
		}
		const witness = witnessOf(changes.witnessName !== undefined ? { witnessName: changes.witnessName ?? null, witnessHost: changes.witnessHost ?? null } : row);
		this.assertWitness(witness, plan ?? this.currentPlan(row.id));
		if (restart) changes.generation = row.generation + 1;
		const drainingBefore = new Set(
			this.ctx.db
				.select({ diskId: diskPoolBranches.diskId })
				.from(diskPoolBranches)
				.where(and(eq(diskPoolBranches.poolId, row.id), eq(diskPoolBranches.draining, true)))
				.all()
				.map((branch) => branch.diskId),
		);
		this.ctx.db.transaction(() => {
			this.ctx.db.update(diskPools).set(changes).where(eq(diskPools.id, row.id)).run();
			if (plan) this.writeMembers(row.id, plan);
		});
		if (restart) this.trackUpdate(principal, row, changes.generation!, { upgrade: Boolean(input.upgrade), members: plan !== null });
		if (plan)
			for (const member of plan)
				for (const disk of member.draining) if (!drainingBefore.has(disk.id)) this.trackDrain(principal, row, member.node, disk);
		this.ctx.audit.record({
			principal,
			action: 'storage.pool.update',
			resource: 'disk-pool',
			resourceId: row.id,
			args: {
				name: row.name,
				tier: input.tier,
				tiering: input.tiering,
				minFreeGb: input.minFreeGb,
				upgrade: input.upgrade,
				members: input.members?.length,
				draining: plan?.flatMap((member) => member.draining.map((disk) => disk.name)),
				externalWitness: input.externalWitness === undefined ? undefined : (input.externalWitness?.name ?? null),
			},
			result: 'ok',
		});
		this.ctx.nodes.bump();
		return this.view(this.requireRow(row.id));
	}

	/**
	 * Delete a pool: each member's helper stops its daemon. Refused while anything is stored on the
	 * pool. The files stay on each disk under `yoal/pool/<pool id>/`, as plain files.
	 */
	remove(principal: Principal, id: string): { ok: true; filesKeptAt: string } {
		this.assertWrite(principal);
		this.assertEnabled();
		const row = this.requireRow(id);
		const disk = row.diskId ? this.ctx.disks.byId(row.diskId) : null;
		if (disk) {
			const holds = this.ctx.disks.holds(disk).filter((hold) => hold !== `the disk pool ${row.name}`);
			if (holds.length) throw new ConflictError(`Pool "${row.name}" still holds ${holds.join(', ')}. Move or delete them first.`);
		}
		const benchesBefore = this.ctx.db
			.select({ id: diskPoolBenches.id })
			.from(diskPoolBenches)
			.where(and(eq(diskPoolBenches.poolId, row.id), inArray(diskPoolBenches.status, ['queued', 'running'])))
			.all();
		this.ctx.db.transaction(() => {
			if (disk) this.ctx.disks.forgetPoolDisk(disk.id);
			this.ctx.db.delete(diskPoolBranches).where(eq(diskPoolBranches.poolId, row.id)).run();
			this.ctx.db.delete(diskPoolMembers).where(eq(diskPoolMembers.poolId, row.id)).run();
			this.ctx.db.delete(diskPoolBenches).where(eq(diskPoolBenches.poolId, row.id)).run();
			this.ctx.db.delete(diskPools).where(eq(diskPools.id, row.id)).run();
		});
		this.ctx.audit.record({ principal, action: 'storage.pool.delete', resource: 'disk-pool', resourceId: row.id, args: { name: row.name }, result: 'ok' });
		const filesKeptAt = `<disk>/yoal/pool/${row.id}/`;
		const inbox = this.ctx.inbox;
		if (inbox) {
			// Work on the pool that never finished ends with it.
			const open = [
				`create:${row.id}`,
				...benchesBefore.map((bench) => bench.id),
				...inbox.activities
					.openFor('pool')
					.map((item) => item.sourceId)
					.filter((sourceId) => sourceId.startsWith(`update:${row.id}:`) || sourceId.startsWith(`drain:${row.id}:`)),
			];
			for (const sourceId of open)
				if (inbox.activities.stateOf('pool', sourceId)?.finished === false)
					inbox.activities.update('pool', sourceId, { status: 'cancelled', message: `The pool ${row.name} was removed.` });
			inbox.activities.track({
				source: 'pool',
				sourceId: `remove:${row.id}`,
				kind: 'pool.remove',
				title: `Remove disk pool ${row.name}`,
				orgId: null,
				visibility: 'platform',
				status: 'succeeded',
				message: `Removed. Each member keeps the pool's files at ${filesKeptAt}.`,
				subject: { kind: 'pool', id: row.id, label: row.name },
				actor: poolActor(principal),
				href: '/settings/storage',
			});
		}
		this.ctx.nodes.bump();
		return { ok: true, filesKeptAt };
	}

	/**
	 * Queue a speed test (D264): `disk` runs through the pool's mount on the primary; `net`
	 * measures from one member to another over the pool's own addresses.
	 */
	bench(principal: Principal, id: string, raw: { kind: 'disk' } | { kind: 'net'; fromNodeId: string; toNodeId: string }): { queued: true } {
		this.assertWrite(principal);
		this.assertEnabled();
		this.expireBenches();
		const row = this.requireRow(id);
		const members = this.members(row.id);
		let from: string;
		let to: string | null = null;
		if (raw.kind === 'disk') {
			const primary = members.find((member) => member.role === 'primary');
			if (!primary) throw new ConflictError(`Pool "${row.name}" has no primary.`);
			from = primary.nodeId;
		} else {
			if (members.length < 2) throw new ConflictError('A network test needs two members.');
			const a = members.find((member) => member.nodeId === raw.fromNodeId);
			const b = members.find((member) => member.nodeId === raw.toNodeId);
			if (!a || !b || a.nodeId === b.nodeId) throw new ValidationError('Pick two different members of the pool.');
			from = a.nodeId;
			to = b.nodeId;
		}
		const busy = this.ctx.db
			.select()
			.from(diskPoolBenches)
			.where(and(eq(diskPoolBenches.poolId, row.id), inArray(diskPoolBenches.status, ['queued', 'running'])))
			.all();
		if (busy.length) throw new ConflictError(`A speed test is already running on pool "${row.name}".`);
		const benchId = `dpb_${randomBytes(12).toString('hex')}`;
		this.ctx.db
			.insert(diskPoolBenches)
			.values({
				id: benchId,
				poolId: row.id,
				kind: raw.kind,
				fromNodeId: from,
				toNodeId: to,
				status: 'queued',
				serveStatus: raw.kind === 'net' ? 'queued' : null,
				requestedBy: principal.userId ?? 'system',
				createdAt: this.ctx.now(),
			})
			.run();
		this.ctx.audit.record({ principal, action: 'storage.pool.bench', resource: 'disk-pool', resourceId: row.id, args: { kind: raw.kind, from, to }, result: 'ok' });
		const nodeName = (nodeId: string) => this.ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, nodeId)).get()?.name ?? nodeId;
		this.ctx.inbox?.activities.track({
			source: 'pool',
			sourceId: benchId,
			kind: `pool.bench.${raw.kind}`,
			title: raw.kind === 'disk' ? `Disk speed test on ${row.name}` : `Network test ${nodeName(from)} → ${nodeName(to!)} on ${row.name}`,
			orgId: null,
			visibility: 'platform',
			status: 'queued',
			message: 'Waiting for the node to start the test…',
			subject: { kind: 'pool', id: row.id, label: row.name },
			actor: poolActor(principal),
			href: '/settings/storage',
		});
		this.ctx.nodes.bump();
		return { queued: true };
	}

	/**
	* How to run the pool's external witness (D263): download the release's static `yoal-pool`,
	* write the token to a root-only file, run `yoal-pool witness` on the pool's port. The token is
	* the pool's cluster secret, so this needs the write permission and is audited.
	*/
	witnessSetup(principal: Principal, id: string): PoolWitnessSetup {
		this.assertWrite(principal);
		this.assertEnabled();
		const row = this.requireRow(id);
		const witness = witnessOf(row);
		if (!witness) throw new ConflictError(`Pool "${row.name}" has no external witness.`);
		if (!row.tokenSealed) throw new ConflictError(`Pool "${row.name}" has no cluster token yet.`);
		const token = this.ctx.secrets.open(KEY_ORG, row.tokenSealed);
		const repo = this.ctx.config.releaseRepo ?? 'KieranHolroyd/yoal';
		const listen = joinHostPort(witness.host, row.port);
		const asset = (arch: string) => `https://github.com/${repo}/releases/download/v${row.version}/yoal-pool-${row.version}-linux-${arch}.tar.gz`;
		const tokenFile = `/etc/yoal-pool/${row.id}.token`;
		const stateDir = `/var/lib/yoal-pool-witness/${row.id}`;
		const peer = externalWitnessPeerId(witness.name);
		const service = `yoal-pool-witness-${row.name}.service`;
		const unit = [
			'[Unit]',
			`Description=Yoal pool witness for ${row.name}`,
			'After=network-online.target',
			'Wants=network-online.target',
			'',
			'[Service]',
			`ExecStart=/usr/local/bin/yoal-pool witness ${listen} --token-file ${tokenFile} --state-dir ${stateDir} --name ${peer}`,
			'Restart=always',
			'RestartSec=2',
			'NoNewPrivileges=yes',
			'ProtectSystem=strict',
			`ReadWritePaths=${stateDir}`,
			'ProtectHome=yes',
			'PrivateTmp=yes',
			'',
			'[Install]',
			'WantedBy=multi-user.target',
		].join('\n');
		const script = [
			'set -eu',
			// Releases ship yoal-pool for amd64 only.
			'case "$(uname -m)" in x86_64|amd64) arch=amd64 ;; *) echo "unsupported CPU: $(uname -m) (yoal-pool is built for amd64 only)" >&2; exit 1 ;; esac',
			`curl -fsSL "${asset('$arch')}" | tar -xz -C /tmp yoal-pool`,
			'install -m 0755 /tmp/yoal-pool /usr/local/bin/yoal-pool && rm -f /tmp/yoal-pool',
			`install -d -m 0700 /etc/yoal-pool ${stateDir}`,
			`(umask 077; printf '%s\\n' '${token}' > ${tokenFile})`,
			`cat > /etc/systemd/system/${service} <<'UNIT'`,
			unit,
			'UNIT',
			`systemctl daemon-reload && systemctl enable --now ${service}`,
		].join('\n');
		this.ctx.audit.record({
			principal,
			action: 'storage.pool.witness.setup',
			resource: 'disk-pool',
			resourceId: row.id,
			args: { name: row.name, witness: witness.name },
			result: 'ok',
		});
		return {
			name: peer,
			listen,
			version: row.version,
			downloads: [{ arch: 'amd64' as const, url: asset('amd64') }],
			token,
			unit: `${unit}\n`,
			script: `${script}\n`,
		};
	}

	/**
	* Move the pool's disk and what is stored on it to the member that holds the lease (§7.6), by
	* hand: what the failover controller does on its own when automatic failover is on.
	*/
	follow(principal: Principal, id: string): PoolMoveReport {
		this.assertWrite(principal);
		this.assertEnabled();
		const row = this.requireRow(id);
		const now = this.ctx.now();
		const graceMs = this.ctx.cluster.get().failover.graceSeconds * 1000;
		const target = this.pendingFailover(row, now, (nodeId) => this.silentFor(nodeId, now) >= graceMs);
		if (!target) throw new ConflictError(`Pool "${row.name}" is already served from the member that holds its lease.`);
		const blocker = this.followBlocker(target);
		if (blocker) throw new ConflictError(blocker);
		return this.moveDependents(target, (write) => this.ctx.sqlite.transaction(write)(), principal);
	}

	// ---------------------------------------------------------------- node protocol

	/**
	 * This node's pools for desired state, or undefined to leave pools alone: while the flag is off
	 * and for an agent without `disk-pools`, so those payloads stay byte-identical.
	 */
	desiredForNode(node: NodeRow): PoolDesired[] | undefined {
		if (!this.enabled() || !nodeHasCapability(node, POOL_CAPABILITY)) return undefined;
		const memberships = this.ctx.db.select().from(diskPoolMembers).where(eq(diskPoolMembers.nodeId, node.id)).all();
		const out: PoolDesired[] = [];
		const nodeRows = new Map(this.ctx.db.select().from(nodes).all().map((row) => [row.id, row]));
		const diskRows = new Map(this.ctx.db.select().from(disks).all().map((row) => [row.id, row]));
		for (const membership of memberships) {
			const pool = this.byId(membership.poolId);
			if (!pool || pool.state === 'removing') continue;
			const desired = this.render(pool, membership, nodeRows, diskRows);
			if (desired) out.push(desired);
		}
		return out.sort((a, b) => a.name.localeCompare(b.name));
	}

	benchTasksForNode(nodeId: string): PoolBenchTask[] {
		if (!this.enabled()) return [];
		this.expireBenches();
		const tasks: PoolBenchTask[] = [];
		const active = this.ctx.db.select().from(diskPoolBenches).where(inArray(diskPoolBenches.status, ['queued', 'running'])).all();
		for (const bench of active.sort((a, b) => a.createdAt - b.createdAt)) {
			if (bench.kind === 'disk') {
				if (bench.fromNodeId === nodeId) tasks.push({ kind: 'disk', id: bench.id, poolId: bench.poolId, sizeMb: 512, seconds: 5 });
				continue;
			}
			const pool = this.byId(bench.poolId);
			if (!pool || !bench.toNodeId) continue;
			const target = this.memberAddress(pool, bench.toNodeId, POOL_BENCH_PORT);
			if (!target) continue;
			if (bench.toNodeId === nodeId && (bench.serveStatus === 'queued' || bench.serveStatus === 'running'))
				tasks.push({ kind: 'net-serve', id: `${bench.id}-serve`, poolId: bench.poolId, listen: target, seconds: SERVE_SECONDS });
			if (bench.fromNodeId === nodeId && bench.serveStatus === 'running')
				tasks.push({ kind: 'net-run', id: bench.id, poolId: bench.poolId, target, streams: 4, seconds: 5 });
		}
		return tasks.slice(0, 16);
	}

	/** `/api/agent/pool-state`: the cluster token of each clustered pool this node is in. */
	agentState(nodeId: string): PoolAgentState {
		const tokens: Record<string, string> = {};
		if (!this.enabled()) return { tokens };
		for (const membership of this.ctx.db.select().from(diskPoolMembers).where(eq(diskPoolMembers.nodeId, nodeId)).all()) {
			const pool = this.byId(membership.poolId);
			if (!pool?.tokenSealed || this.members(pool.id).length < 2) continue;
			tokens[pool.id] = this.ctx.secrets.open(KEY_ORG, pool.tokenSealed);
		}
		return { tokens };
	}

	/** Heartbeat: each pool daemon's status on this node. Moves pool state and registers the disk. */
	applyStatus(nodeId: string, raw: unknown[]): void {
		const now = this.ctx.now();
		const touched = new Set<string>();
		for (const item of raw) {
			const parsed = poolStatusSchema.safeParse(item);
			if (!parsed.success) continue;
			const status = parsed.data;
			const member = this.ctx.db
				.select()
				.from(diskPoolMembers)
				.where(and(eq(diskPoolMembers.poolId, status.poolId), eq(diskPoolMembers.nodeId, nodeId)))
				.get();
			if (!member) continue;
			this.ctx.db
				.update(diskPoolMembers)
				.set({ statusJson: JSON.stringify(status), statusAt: now })
				.where(and(eq(diskPoolMembers.poolId, status.poolId), eq(diskPoolMembers.nodeId, nodeId)))
				.run();
			touched.add(status.poolId);
		}
		for (const poolId of touched) this.settle(poolId, now);
	}

	applyBenchResults(nodeId: string, raw: unknown[]): void {
		const now = this.ctx.now();
		for (const item of raw) {
			const parsed = poolBenchResultSchema.safeParse(item);
			if (!parsed.success) continue;
			const result = parsed.data;
			const serve = result.taskId.endsWith('-serve');
			const id = serve ? result.taskId.slice(0, -'-serve'.length) : result.taskId;
			const bench = this.ctx.db.select().from(diskPoolBenches).where(eq(diskPoolBenches.id, id)).get();
			if (!bench || bench.status === 'succeeded' || bench.status === 'failed') continue;
			if (serve) {
				if (bench.toNodeId !== nodeId) continue;
				const failed = result.status === 'failed';
				this.ctx.db
					.update(diskPoolBenches)
					.set({
						serveStatus: result.status,
						...(failed ? { status: 'failed', error: `Listener: ${result.error ?? 'failed'}`, finishedAt: now } : {}),
					})
					.where(eq(diskPoolBenches.id, id))
					.run();
				if (failed) this.ctx.inbox?.activities.update('pool', id, { status: 'failed', error: `Listener: ${result.error ?? 'failed'}` });
				else if (result.status === 'running') this.ctx.inbox?.activities.update('pool', id, { status: 'running', message: 'Listener ready; measuring…' });
				this.ctx.nodes.bump();
				continue;
			}
			if (bench.fromNodeId !== nodeId) continue;
			const final = result.status !== 'running';
			this.ctx.db
				.update(diskPoolBenches)
				.set({
					status: result.status,
					resultJson: result.status === 'succeeded' ? JSON.stringify(result) : bench.resultJson,
					error: result.error,
					...(final ? { finishedAt: now } : {}),
				})
				.where(eq(diskPoolBenches.id, id))
				.run();
			this.ctx.inbox?.activities.update(
				'pool',
				id,
				result.status === 'running'
					? { status: 'running', message: 'Measuring…' }
					: result.status === 'succeeded'
						? { status: 'succeeded', message: benchSummary(bench.kind, result) }
						: { status: 'failed', error: result.error ?? 'The test failed on the node.' },
			);
			if (final) this.ctx.nodes.bump();
		}
	}

	/** Node id to display name, read from the nodes table. Callers on a tick should reuse one map. */
	private nodeNames(): Map<string, string> {
		return new Map(this.ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes).all().map((row) => [row.id, row.name]));
	}

	/** Alerts for the failover controller's tick (docs/ALERTS.md): failed daemons, no primary, lag. */
	alerts(now: number = this.ctx.now()): PoolAlert[] {
		if (!this.enabled()) return [];
		const names = this.nodeNames();
		this.expireRollouts(now, names);
		const out: PoolAlert[] = [];
		for (const pool of this.rows()) {
			const members = this.members(pool.id);
			const statuses = members.map((member) => ({ member, status: statusOf(member), fresh: member.statusAt !== null && now - member.statusAt <= STALE_MS }));
			for (const { member, status, fresh } of statuses) {
				const key = `pool:${pool.id}:${member.nodeId}:failed`;
				const node = names.get(member.nodeId) ?? member.nodeId;
				if (fresh && status?.state === 'failed')
					out.push({
						key,
						title: `Disk pool ${pool.name} failed on ${node}`,
						detail: status.error ?? 'The pool daemon is not running.',
						severity: member.role === 'primary' ? 'critical' : 'warning',
					});
				else if (fresh && status?.state === 'running')
					out.push({ key, title: `Disk pool ${pool.name} runs on ${node} again`, detail: 'The daemon is up.', severity: 'info', status: 'resolved' });
				if (member.role === 'replica' && fresh && status?.state === 'running') {
					const lagKey = `pool:${pool.id}:${member.nodeId}:lag`;
					const heard = status.lastHeardAt ? Date.parse(status.lastHeardAt) : null;
					const behind = status.behindOps ?? 0;
					if (behind > LAG_ALERT_OPS || (heard !== null && now - heard > LAG_ALERT_MS))
						out.push({
							key: lagKey,
							title: `Replica of disk pool ${pool.name} on ${node} is behind`,
							detail: `${behind} operations behind${heard ? `, last heard from the primary ${Math.round((now - heard) / 60_000)} min ago` : ''}. If the primary is lost now, those changes are lost with it.`,
							severity: 'warning',
						});
					else out.push({ key: lagKey, title: `Replica of disk pool ${pool.name} on ${node} caught up`, detail: `${behind} operations behind.`, severity: 'info', status: 'resolved' });
				}
			}
			const storage = statuses.filter(({ member }) => member.role !== 'witness');
			if (storage.length > 1 && storage.every(({ fresh, status }) => fresh && status?.state === 'running')) {
				const noPrimaryKey = `pool:${pool.id}:no-primary`;
				if (!storage.some(({ status }) => status?.role === 'primary'))
					out.push({
						key: noPrimaryKey,
						title: `Disk pool ${pool.name} has no primary`,
						detail: 'Every member is fenced or following: writes are refused until a quorum elects a primary. Check that the members (and the witness) can reach each other.',
						severity: 'critical',
					});
				else out.push({ key: noPrimaryKey, title: `Disk pool ${pool.name} has a primary again`, detail: 'Writes are accepted.', severity: 'info', status: 'resolved' });
				const degraded = storage.flatMap(({ status }) => status?.degraded ?? []);
				const degradedKey = `pool:${pool.id}:degraded`;
				if (degraded.length)
					out.push({
						key: degradedKey,
						title: `Disk pool ${pool.name} is replicating asynchronously`,
						detail: `The sync replica${degraded.length > 1 ? 's' : ''} ${degraded.map((id) => names.get(id) ?? id).join(', ')} fell behind and ${degraded.length > 1 ? 'were' : 'was'} demoted to async; it is promoted back once it catches up.`,
						severity: 'warning',
					});
				else out.push({ key: degradedKey, title: `Disk pool ${pool.name} replicates synchronously again`, detail: 'Every sync replica is in step.', severity: 'info', status: 'resolved' });
			}
		}
		return out;
	}

	// ---------------------------------------------------------------- internals

	/** Pool state from its members' reports; registers the mounted pool as a disk on the primary. */
	private settle(poolId: string, now: number): void {
		const pool = this.byId(poolId);
		if (!pool || pool.state === 'removing') return;
		const members = this.members(pool.id);
		const reports = members.map((member) => ({ member, status: statusOf(member), fresh: member.statusAt !== null && now - member.statusAt <= STALE_MS }));
		const names = new Map(this.ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes).all().map((row) => [row.id, row.name]));
		let state: PoolState = 'pending';
		let message: string | null = null;
		const failed = reports.find(({ status, fresh }) => fresh && status?.state === 'failed' && status.generation === pool.generation);
		const primary = reports.find(({ member }) => member.role === 'primary');
		if (failed) {
			state = failed.member.role === 'primary' ? 'failed' : 'degraded';
			message = `${names.get(failed.member.nodeId) ?? failed.member.nodeId}: ${failed.status?.error ?? 'failed'}`;
		} else if (reports.every(({ status, fresh }) => fresh && status?.state === 'running' && status.generation === pool.generation)) {
			const degraded = reports.some(({ status }) => (status?.degraded.length ?? 0) > 0 || status?.role === 'fenced');
			state = degraded ? 'degraded' : 'ready';
			message = degraded ? 'A replica is behind or a member is fenced.' : null;
		} else if (primary?.fresh && primary.status?.state === 'running') {
			state = 'degraded';
			message = 'A member has not started this version of the pool yet.';
		}
		if (state !== pool.state || message !== pool.message)
			this.ctx.db.update(diskPools).set({ state, message, updatedAt: now }).where(eq(diskPools.id, pool.id)).run();
		this.mirrorRollouts(pool, reports, state, message);
		this.mirrorDrains(pool, reports);
		// The mounted pool becomes a disk on its primary node once the inventory shows it.
		if (!pool.diskId && primary?.status?.mounted && primary.status.state === 'running') {
			const disk = this.ctx.disks.registerPool({
				nodeId: primary.member.nodeId,
				poolId: pool.id,
				name: pool.name,
				tier: pool.tier,
				sourceKey: poolSourceKey(pool.id),
			});
			if (disk) this.ctx.db.update(diskPools).set({ diskId: disk.id, updatedAt: now }).where(eq(diskPools.id, pool.id)).run();
		}
		// Which member holds the lease now (after a failover, a replica): the disk row follows it in
		// failoverTick / follow.
		const acting = actingOf(reports);
		if (acting && acting !== pool.actingNodeId)
			this.ctx.db.update(diskPools).set({ actingNodeId: acting, updatedAt: now }).where(eq(diskPools.id, pool.id)).run();
		// A draining disk leaves once its member's daemon, running this generation, reports it empty.
		const drained = this.ctx.db
			.select()
			.from(diskPoolBranches)
			.where(and(eq(diskPoolBranches.poolId, pool.id), eq(diskPoolBranches.draining, true)))
			.all()
			.filter((branch) => {
				const report = reports.find(({ member }) => member.nodeId === branch.nodeId);
				if (!report?.fresh || report.status?.state !== 'running' || report.status.generation !== pool.generation) return false;
				return report.status.branches.some((item) => item.diskId === branch.diskId && item.drain?.done === true);
			});
		if (drained.length) {
			for (const branch of drained) {
				const disk = this.ctx.disks.byId(branch.diskId);
				this.ctx.inbox?.activities.update('pool', `drain:${pool.id}:${branch.diskId}`, {
					status: 'succeeded',
					message: `${disk?.name ?? branch.diskId} is empty and has left ${pool.name}.`,
				});
			}
			this.ctx.db.transaction(() => {
				for (const branch of drained) this.ctx.db.delete(diskPoolBranches).where(eq(diskPoolBranches.diskId, branch.diskId)).run();
				this.ctx.db.update(diskPools).set({ generation: pool.generation + 1, updatedAt: now }).where(eq(diskPools.id, pool.id)).run();
			});
			this.ctx.audit.record({
				action: 'storage.pool.disk.drained',
				resource: 'disk-pool',
				resourceId: pool.id,
				args: { name: pool.name, disks: drained.map((branch) => branch.diskId) },
				result: 'ok',
			});
			this.ctx.nodes.bump();
		}
	}

	/**
	* Failover controller step, holding its lease (§7.6): once another member holds a pool's lease
	* and the node its disk row is on is lost (or answers as a replica), move the disk row and what is
	* stored on it there. With automatic failover off it only pages; a person presses **Move apps**.
	*/
	failoverTick(input: { now: number; lost: (nodeId: string) => boolean; automatic: boolean; fenced: (write: () => void) => void }): PoolAlert[] {
		if (!this.enabled()) return [];
		const out: PoolAlert[] = [];
		// Node names are read once per tick, and only if some pool has a pending move.
		let names: Map<string, string> | null = null;
		for (const pool of this.rows()) {
			const key = `pool:${pool.id}:failover`;
			const target = this.pendingFailover(pool, input.now, input.lost);
			if (!target) {
				out.push({ key, title: `Disk pool ${pool.name} is served from its lease holder`, detail: 'Nothing to move.', severity: 'info', status: 'resolved' });
				continue;
			}
			names ??= this.nodeNames();
			const from = names.get(target.from) ?? target.from;
			const to = names.get(target.to) ?? target.to;
			if (!input.automatic) {
				out.push({
					key,
					title: `Disk pool ${pool.name} failed over to ${to}`,
					detail: `${to} holds the pool's lease and writes now, but what is stored on the pool still runs on ${from}, which sees it read-only. Press "Move apps to ${to}" in System → Disks & shares, or turn on automatic failover.`,
					severity: 'critical',
				});
				continue;
			}
			const blocker = this.followBlocker(target);
			if (blocker) {
				out.push({ key, title: `Disk pool ${pool.name} cannot follow its failover to ${to} yet`, detail: blocker, severity: 'critical' });
				continue;
			}
			const report = this.moveDependents(target, input.fenced, null);
			out.push({
				key,
				title: `Disk pool ${pool.name} moved to ${to}`,
				detail: `After ${from} was lost, the pool and ${describeMove(report)} now run on ${to}.${report.skipped.length ? ` Not moved: ${report.skipped.join('; ')}.` : ''}`,
				severity: 'warning',
			});
		}
		return out;
	}

	/** One member's `PoolDesired`, or null when an address it needs is missing. */
	private render(pool: PoolRow, member: MemberRow, nodeRows: Map<string, NodeRow>, diskRows: Map<string, DiskRow>): PoolDesired | null {
		const members = this.members(pool.id);
		const branches = this.ctx.db
			.select()
			.from(diskPoolBranches)
			.where(and(eq(diskPoolBranches.poolId, pool.id), eq(diskPoolBranches.nodeId, member.nodeId)))
			.all()
			.flatMap((branch) => {
				const disk = diskRows.get(branch.diskId);
				return disk ? [{ diskId: disk.id, tier: disk.tier, ...(branch.draining ? { drain: true as const } : {}) }] : [];
			})
			.sort((a, b) => a.diskId.localeCompare(b.diskId));
		if (member.role !== 'witness' && branches.length === 0) return null;
		let cluster: PoolDesired['cluster'] = null;
		if (members.length > 1) {
			const listen = this.memberAddress(pool, member.nodeId, pool.port, nodeRows);
			if (!listen) return null;
			const anySync = members.some((other) => other.role === 'replica' && other.mode === 'sync');
			const peers: NonNullable<PoolDesired['cluster']>['peers'] = [];
			for (const other of members) {
				if (other.nodeId === member.nodeId) continue;
				const address = this.memberAddress(pool, other.nodeId, pool.port, nodeRows);
				if (!address) return null;
				peers.push({
					nodeId: other.nodeId,
					address,
					role: other.role === 'witness' ? 'witness' : 'storage',
					// The configured primary, seen from a replica that took over, gets the strongest mode in use.
					mode: other.role === 'witness' ? 'async' : other.role === 'primary' ? (anySync ? 'sync' : 'async') : other.mode,
				});
			}
			const witness = witnessOf(pool);
			if (witness)
				peers.push({ nodeId: externalWitnessPeerId(witness.name), address: joinHostPort(witness.host, pool.port), role: 'witness', mode: 'async' });
			cluster = { listen, leaseSeconds: pool.leaseSeconds, syncTimeoutSeconds: pool.syncTimeoutSeconds, peers: peers.sort((a, b) => a.nodeId.localeCompare(b.nodeId)) };
		}
		return {
			id: pool.id,
			name: pool.name,
			role: member.role,
			generation: pool.generation,
			release: { version: pool.version, repo: this.ctx.config.releaseRepo ?? 'KieranHolroyd/yoal' },
			branches: member.role === 'witness' ? [] : branches,
			tiering: tieringOf(pool),
			minFreeGb: pool.minFreeGb,
			cluster,
		};
	}

	/** `host:port` for a member on its chosen network, or null when the node has no such address. */
	private memberAddress(pool: PoolRow, nodeId: string, port: number, nodeRows?: Map<string, NodeRow>): string | null {
		const member = this.ctx.db
			.select()
			.from(diskPoolMembers)
			.where(and(eq(diskPoolMembers.poolId, pool.id), eq(diskPoolMembers.nodeId, nodeId)))
			.get();
		const node = nodeRows?.get(nodeId) ?? this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!member || !node) return null;
		const host = hostFor(node, member.network);
		return host ? (host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`) : null;
	}

	/**
	* The move a failover asks for: another storage member reports that it holds the lease (and has
	* the pool mounted), while the node the pool's disk row is on is lost or answers as a replica.
	*/
	private pendingFailover(pool: PoolRow, now: number, lost: (nodeId: string) => boolean): PoolFailover | null {
		if (!pool.diskId) return null;
		const disk = this.ctx.disks.byId(pool.diskId);
		if (!disk) return null;
		const reports = this.members(pool.id).map((member) => ({
			member,
			status: statusOf(member),
			fresh: member.statusAt !== null && now - member.statusAt <= STALE_MS,
		}));
		const acting = actingOf(reports);
		if (!acting || acting === disk.nodeId) return null;
		if (!reports.find(({ member }) => member.nodeId === acting)?.status?.mounted) return null;
		const holder = reports.find(({ member }) => member.nodeId === disk.nodeId);
		const gone =
			!holder ||
			lost(disk.nodeId) ||
			(holder.fresh && holder.status?.state === 'running' && holder.status.role !== 'primary' && holder.status.role !== null);
		return gone ? { pool, disk, from: disk.nodeId, to: acting } : null;
	}

	/** Projects with something on this disk: app volumes, or an attached database, storage or queue. */
	private dependentProjects(diskId: string): Set<string> {
		const out = new Set<string>();
		for (const row of this.ctx.db.select({ projectId: appVolumes.projectId }).from(appVolumes).where(eq(appVolumes.diskId, diskId)).all())
			out.add(row.projectId);
		for (const row of this.ctx.db
			.select({ projectId: databaseAttachments.projectId })
			.from(databaseAttachments)
			.innerJoin(databases, eq(databases.id, databaseAttachments.databaseId))
			.where(eq(databases.diskId, diskId))
			.all())
			out.add(row.projectId);
		for (const row of this.ctx.db
			.select({ projectId: storageAttachments.projectId })
			.from(storageAttachments)
			.innerJoin(storageInstances, eq(storageInstances.id, storageAttachments.storageId))
			.where(eq(storageInstances.diskId, diskId))
			.all())
			out.add(row.projectId);
		for (const row of this.ctx.db
			.select({ projectId: brokerAttachments.projectId })
			.from(brokerAttachments)
			.innerJoin(brokers, eq(brokers.id, brokerAttachments.brokerId))
			.where(eq(brokers.diskId, diskId))
			.all())
			out.add(row.projectId);
		return out;
	}

	/** Why following a failover must wait: something on the pool is in the middle of a move. */
	private followBlocker(target: PoolFailover): string | null {
		const quiesced = this.ctx.moves.quiescedProjectIds();
		for (const projectId of this.dependentProjects(target.disk.id)) {
			if (this.ctx.relocations.isRelocating(projectId))
				return `A project stored on pool "${target.pool.name}" is moving to another node with its data; it follows once that finishes.`;
			if (quiesced.has(projectId)) return `A project stored on pool "${target.pool.name}" is stopped while its database moves; it follows once that finishes.`;
		}
		return null;
	}

	/**
	* Re-point the pool's disk row and everything stored on it from `from` to `to` (§7.6). Nothing
	* is copied (the pool already replicated the files) and nothing is purged on `from` (a purge
	* there would delete the replica the pool keeps). Databases, storage and queues get fresh ports
	* on the new node; app copies move with `failover` (no surge: never two writers on one volume).
	* A database with replicas of its own is left to the database failover.
	*/
	private moveDependents(target: PoolFailover, fenced: (write: () => void) => void, principal: Principal | null): PoolMoveReport {
		const { pool, disk, from, to } = target;
		const report: PoolMoveReport = { from, to, databases: [], storage: [], queues: [], volumes: [], workloads: 0, skipped: [] };
		const now = this.ctx.now();
		const movedDatabases: string[] = [];
		fenced(() => {
			this.ctx.disks.movePoolDisk(disk.id, to);
			for (const row of this.ctx.db.select().from(databases).where(and(eq(databases.diskId, disk.id), eq(databases.nodeId, from))).all()) {
				const replicas = this.ctx.db
					.select({ id: databaseReplicas.id })
					.from(databaseReplicas)
					.where(and(eq(databaseReplicas.databaseId, row.id), isNull(databaseReplicas.removingAt)))
					.all();
				if (replicas.length) {
					report.skipped.push(`database ${row.name} (it has replicas; its own failover promotes one)`);
					continue;
				}
				this.ctx.db
					.update(databases)
					.set({
						nodeId: to,
						hostPort: this.ctx.databases.allocatePort(to),
						poolerPort: row.poolerPort === null ? null : this.ctx.databases.allocatePoolerPort(to),
						status: 'pending',
						message: null,
						updatedAt: now,
					})
					.where(eq(databases.id, row.id))
					.run();
				report.databases.push(row.name);
				movedDatabases.push(row.id);
			}
			for (const row of this.ctx.db
				.select()
				.from(storageInstances)
				.where(and(eq(storageInstances.diskId, disk.id), eq(storageInstances.nodeId, from)))
				.all()) {
				this.ctx.db
					.update(storageInstances)
					.set({ nodeId: to, hostPort: this.ctx.storage.allocatePort(to), status: 'pending', updatedAt: now })
					.where(eq(storageInstances.id, row.id))
					.run();
				report.storage.push(row.name);
			}
			for (const row of this.ctx.db.select().from(brokers).where(and(eq(brokers.diskId, disk.id), eq(brokers.nodeId, from))).all()) {
				this.ctx.db
					.update(brokers)
					.set({ nodeId: to, hostPort: this.ctx.brokers.allocatePort(to), status: 'pending', updatedAt: now })
					.where(eq(brokers.id, row.id))
					.run();
				report.queues.push(row.name);
			}
			for (const row of this.ctx.db.select().from(appVolumes).where(and(eq(appVolumes.diskId, disk.id), eq(appVolumes.nodeId, from))).all()) {
				this.ctx.db.update(appVolumes).set({ nodeId: to, updatedAt: now }).where(eq(appVolumes.id, row.id)).run();
				report.volumes.push(row.name);
			}
			this.ctx.db.update(diskPools).set({ actingNodeId: to, updatedAt: now }).where(eq(diskPools.id, pool.id)).run();
		});
		// The apps that use them run where their data now is (D56 attachments, app volumes).
		for (const projectId of this.dependentProjects(disk.id)) {
			for (const workload of this.ctx.db.select().from(workloads).where(eq(workloads.projectId, projectId)).all()) {
				const copies = this.ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
				const ids = copies.length ? copies.filter((copy) => copy.nodeId === from).map((copy) => copy.id) : workload.nodeId === from ? [workload.id] : [];
				for (const id of ids) {
					fenced(() => this.ctx.workloads.moveReplica(id, to, 'failover'));
					report.workloads += 1;
				}
			}
		}
		for (const id of movedDatabases) this.ctx.endpoints.reconcileForDatabase(id);
		this.ctx.projects.bump();
		this.ctx.nodes.bump();
		this.ctx.audit.record({
			...(principal ? { principal } : {}),
			action: 'storage.pool.failover',
			resource: 'disk-pool',
			resourceId: pool.id,
			args: { name: pool.name, ...report },
			result: 'ok',
		});
		return report;
	}

	private silentFor(nodeId: string, now: number): number {
		const row = this.ctx.db.select({ last: nodes.lastHeartbeatAt, created: nodes.createdAt }).from(nodes).where(eq(nodes.id, nodeId)).get();
		return row ? Math.max(0, now - (row.last ?? row.created)) : Number.POSITIVE_INFINITY;
	}

	/** The external witness fits the members: no witness node besides it, two storage members, not one of them. */
	private assertWitness(witness: PoolExternalWitness | null, plan: MemberPlan[]): void {
		if (!witness) return;
		if (plan.some((member) => member.role === 'witness'))
			throw new ValidationError('A pool has at most one witness: drop the witness node or the external witness.');
		if (plan.filter((member) => member.role !== 'witness').length < 2)
			throw new ValidationError('A witness breaks ties between two storage members; add a replica first.');
		if (plan.some((member) => hostFor(member.node, member.network) === witness.host))
			throw new ValidationError('The external witness must be a machine of its own, not one of the members.');
	}

	/** The current membership as a plan (for checks that need it when the members do not change). */
	private currentPlan(poolId: string): MemberPlan[] {
		const branches = this.ctx.db.select().from(diskPoolBranches).where(eq(diskPoolBranches.poolId, poolId)).all();
		return this.members(poolId).flatMap((member) => {
			const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, member.nodeId)).get();
			if (!node) return [];
			const diskOf = (draining: boolean) =>
				branches
					.filter((branch) => branch.nodeId === member.nodeId && branch.draining === draining)
					.flatMap((branch) => this.ctx.db.select().from(disks).where(eq(disks.id, branch.diskId)).all());
			return [{ node, role: member.role, mode: member.mode, network: member.network, disks: diskOf(false), draining: diskOf(true) }];
		});
	}

	/** Check a member list against the rules above; `existing` is the pool being changed. */
	private validateMembers(raw: PoolMemberInput[], existing: PoolRow | null): MemberPlan[] {
		const primaries = raw.filter((member) => member.role === 'primary');
		if (primaries.length !== 1) throw new ValidationError('A pool has exactly one primary node.');
		if (raw.filter((member) => member.role === 'witness').length > 1) throw new ValidationError('A pool has at most one witness.');
		if (raw.length > 9) throw new ValidationError('A pool has at most nine members.');
		const seen = new Set<string>();
		const branchIds = this.branchDiskIds();
		const ownBranches = existing
			? new Set(this.ctx.db.select().from(diskPoolBranches).where(eq(diskPoolBranches.poolId, existing.id)).all().map((row) => row.diskId))
			: new Set<string>();
		const poolDisks = new Set(this.rows().map((row) => row.diskId).filter((id): id is string => id !== null));
		const plan: MemberPlan[] = [];
		for (const member of raw) {
			const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, member.nodeId)).get();
			if (!node) throw new NotFoundError(`Node ${member.nodeId}`);
			if (seen.has(node.id)) throw new ValidationError(`${node.name} is listed twice.`);
			seen.add(node.id);
			if (!nodeHasCapability(node, POOL_CAPABILITY))
				throw new ConflictError(`${node.name} runs an agent that cannot run disk pools yet. Update it, then retry.`);
			const diskIds = [...new Set(member.diskIds)];
			if (member.role === 'witness' && diskIds.length) throw new ValidationError(`The witness ${node.name} stores no data; give it no disks.`);
			if (member.role !== 'witness' && diskIds.length === 0) throw new ValidationError(`Pick at least one disk on ${node.name}.`);
			const memberDisks: DiskRow[] = [];
			for (const diskId of diskIds) {
				const disk = this.ctx.db.select().from(disks).where(eq(disks.id, diskId)).get();
				if (!disk || disk.nodeId !== node.id) throw new ValidationError(`Disk ${diskId} is not on ${node.name}.`);
				if (disk.status !== 'ready') throw new ConflictError(`Disk "${disk.name}" on ${node.name} is ${disk.status}.`);
				if (disk.remote) throw new ValidationError(`Disk "${disk.name}" is a network share; a pool needs local disks.`);
				if (disk.sourceKey.startsWith('pool:') || poolDisks.has(disk.id)) throw new ValidationError(`Disk "${disk.name}" is itself a pool.`);
				if (disk.mountPath.startsWith(`${POOL_MOUNT_ROOT}/`)) throw new ValidationError(`Disk "${disk.name}" is inside a pool.`);
				if (branchIds.has(disk.id) && !ownBranches.has(disk.id))
					throw new ConflictError(`Disk "${disk.name}" is already in the pool "${this.poolOfBranch(disk.id)}".`);
				memberDisks.push(disk);
			}
			plan.push({ node, role: member.role, mode: member.role === 'replica' ? member.mode : 'async', network: member.network, disks: memberDisks, draining: [] });
		}
		const primary = plan.find((member) => member.role === 'primary')!;
		if (existing) {
			const current = this.members(existing.id);
			const currentPrimary = current.find((member) => member.role === 'primary');
			if (currentPrimary && currentPrimary.nodeId !== primary.node.id)
				throw new ConflictError('The primary node of a pool cannot change: a replica resyncing from a new primary would drop the files only the old one has.');
			// A disk left out of a member that stays is drained, not dropped: its files move to that
			// member's other disks first, and it leaves once the daemon reports it empty (settle()).
			// A member left out leaves at once: the others still hold every file.
			const rows = this.ctx.db.select().from(diskPoolBranches).where(eq(diskPoolBranches.poolId, existing.id)).all();
			for (const member of plan) {
				const listed = new Set(member.disks.map((disk) => disk.id));
				for (const branch of rows.filter((row) => row.nodeId === member.node.id && !listed.has(row.diskId))) {
					const disk = this.ctx.db.select().from(disks).where(eq(disks.id, branch.diskId)).get();
					if (disk) member.draining.push(disk);
				}
			}
		}
		if (plan.length > 1) {
			for (const member of plan) {
				if (!hostFor(member.node, member.network))
					throw new ValidationError(
						member.network === 'overlay'
							? `${member.node.name} has no overlay address; put it on the managed overlay or pick its private network.`
							: `${member.node.name} has no private-network IP address (its LAN endpoint must be an IP address).`,
					);
				if (member.network === 'private') {
					const network = member.node.privateNetwork;
					const outside = plan.filter((other) => other !== member && (!network || other.node.privateNetwork !== network));
					if (!network || outside.length)
						throw new ValidationError(
							`${member.node.name} can use its private network only if every member names the same private network${network ? ` ("${network}")` : ''}; ${outside.map((other) => other.node.name).join(', ') || 'it names none'}.`,
						);
				}
				if (member.role === 'replica' && member.mode === 'sync') {
					const shared = member.node.privateNetwork && member.node.privateNetwork === primary.node.privateNetwork;
					if (!shared)
						throw new ValidationError(
							`Sync replication needs ${member.node.name} and ${primary.node.name} on the same named private network: every write waits for the replica, so across the internet each one would pay the round trip. Use async for ${member.node.name}, or name their shared network on both nodes.`,
						);
				}
			}
		}
		return plan;
	}

	private writeMembers(poolId: string, plan: MemberPlan[]): void {
		const previous = new Map(this.members(poolId).map((member) => [member.nodeId, member]));
		this.ctx.db.delete(diskPoolMembers).where(eq(diskPoolMembers.poolId, poolId)).run();
		this.ctx.db.delete(diskPoolBranches).where(eq(diskPoolBranches.poolId, poolId)).run();
		for (const member of plan) {
			const before = previous.get(member.node.id);
			this.ctx.db
				.insert(diskPoolMembers)
				.values({
					poolId,
					nodeId: member.node.id,
					role: member.role,
					mode: member.mode,
					network: member.network,
					statusJson: before?.statusJson ?? null,
					statusAt: before?.statusAt ?? null,
				})
				.run();
			for (const disk of member.disks) this.ctx.db.insert(diskPoolBranches).values({ diskId: disk.id, poolId, nodeId: member.node.id }).run();
			for (const disk of member.draining)
				this.ctx.db.insert(diskPoolBranches).values({ diskId: disk.id, poolId, nodeId: member.node.id, draining: true }).run();
		}
	}

	/** The current membership in the shape `planKey` builds, to tell a real change from a resend. */
	private membersKey(poolId: string): string {
		const branches = this.ctx.db.select().from(diskPoolBranches).where(eq(diskPoolBranches.poolId, poolId)).all();
		return JSON.stringify(
			this.members(poolId)
				.map((member) => ({
					nodeId: member.nodeId,
					role: member.role,
					mode: member.mode,
					network: member.network,
					disks: branches.filter((branch) => branch.nodeId === member.nodeId && !branch.draining).map((branch) => branch.diskId).sort(),
					draining: branches.filter((branch) => branch.nodeId === member.nodeId && branch.draining).map((branch) => branch.diskId).sort(),
				}))
				.sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
		);
	}

	private freePort(): number {
		const used = new Set(this.rows().map((row) => row.port));
		for (let port = POOL_PORT_MIN; port <= POOL_PORT_MAX; port += 1) if (!used.has(port)) return port;
		throw new ConflictError(`This install already has ${POOL_PORT_MAX - POOL_PORT_MIN + 1} pools, the most it supports.`);
	}

	private expireBenches(): void {
		const stale = and(inArray(diskPoolBenches.status, ['queued', 'running']), lt(diskPoolBenches.createdAt, this.ctx.now() - BENCH_TIMEOUT_MS));
		const expired = this.ctx.inbox ? this.ctx.db.select({ id: diskPoolBenches.id }).from(diskPoolBenches).where(stale).all() : [];
		this.ctx.db
			.update(diskPoolBenches)
			.set({ status: 'failed', error: 'The node did not finish the test in time.', finishedAt: this.ctx.now() })
			.where(stale)
			.run();
		for (const bench of expired)
			this.ctx.inbox?.activities.update('pool', bench.id, { status: 'failed', error: 'The node did not finish the test in time.' });
	}

	/** A generation-bumping update (settings, upgrade, membership) is an activity until every member runs it. */
	private trackUpdate(principal: Principal, row: PoolRow, generation: number, why: { upgrade: boolean; members: boolean }): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		// An older update still open is overtaken: members go straight to the newer generation.
		for (const open of this.openRollouts(row.id))
			if (open.sourceId.startsWith('update:'))
				inbox.activities.update('pool', open.sourceId, { status: 'cancelled', message: `Overtaken by generation ${generation}.` });
		const total = this.members(row.id).length;
		inbox.activities.track({
			source: 'pool',
			sourceId: `update:${row.id}:${generation}`,
			kind: why.upgrade ? 'pool.upgrade' : why.members ? 'pool.members' : 'pool.update',
			title: why.upgrade
				? `Upgrade disk pool ${row.name} to yoal-pool ${this.options.version}`
				: why.members
					? `Change the members of disk pool ${row.name}`
					: `Apply settings to disk pool ${row.name}`,
			orgId: null,
			visibility: 'platform',
			status: 'running',
			message: `Restarting members on generation ${generation}…`,
			progress: { done: 0, total },
			subject: { kind: 'pool', id: row.id, label: row.name },
			actor: poolActor(principal),
			href: '/settings/storage',
		});
	}

	/** A disk leaving a pool: an activity until its member's daemon reports it empty. */
	private trackDrain(principal: Principal, row: PoolRow, node: NodeRow, disk: DiskRow): void {
		this.ctx.inbox?.activities.track({
			source: 'pool',
			sourceId: `drain:${row.id}:${disk.id}`,
			kind: 'pool.drain',
			title: `Drain ${disk.name} out of disk pool ${row.name}`,
			orgId: null,
			visibility: 'platform',
			status: 'running',
			message: `Moving its files to the other disks on ${node.name}…`,
			subject: { kind: 'disk', id: disk.id, label: disk.name },
			actor: poolActor(principal),
			href: '/settings/storage',
		});
	}

	/** The pool's open create and update activities, with the generation each waits for. */
	private openRollouts(poolId: string): Array<{ sourceId: string; generation: number }> {
		const inbox = this.ctx.inbox;
		if (!inbox) return [];
		return inbox.activities.openFor('pool').flatMap(({ sourceId }) => {
			if (sourceId === `create:${poolId}`) return [{ sourceId, generation: 1 }];
			const prefix = `update:${poolId}:`;
			if (!sourceId.startsWith(prefix)) return [];
			const generation = Number(sourceId.slice(prefix.length));
			return Number.isInteger(generation) ? [{ sourceId, generation }] : [];
		});
	}

	/**
	 * A create or update follows its members' reports: progress is members running its generation
	 * or a newer one; done once all do (ready, or degraded only because a replica is behind), failed
	 * when the primary fails. Later state changes are alerts, not these activities.
	 */
	private mirrorRollouts(
		pool: PoolRow,
		reports: Array<{ member: MemberRow; status: PoolStatus | null; fresh: boolean }>,
		state: PoolState,
		message: string | null,
	): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		for (const open of this.openRollouts(pool.id)) {
			const running = reports.filter(({ status, fresh }) => fresh && status?.state === 'running' && status.generation >= open.generation).length;
			const progress = { done: running, total: reports.length };
			const verb = open.sourceId.startsWith('create:') ? 'start' : 'restart';
			if (state === 'failed') {
				inbox.activities.update('pool', open.sourceId, { status: 'failed', progress, error: message ?? `The pool failed to ${verb}.` });
				continue;
			}
			if (running === reports.length && (state === 'ready' || state === 'degraded')) {
				inbox.activities.update('pool', open.sourceId, {
					status: 'succeeded',
					progress,
					message: state === 'ready' ? `${pool.name} is running on every member.` : `${pool.name} is running. ${message ?? ''}`.trim(),
				});
				continue;
			}
			inbox.activities.update('pool', open.sourceId, {
				status: 'running',
				progress,
				message: state === 'degraded' && message ? message : `${running} of ${reports.length} members running`,
			});
		}
	}

	/** Drain progress from the member's report: what is left, and why something cannot move yet. */
	private mirrorDrains(pool: PoolRow, reports: Array<{ member: MemberRow; status: PoolStatus | null; fresh: boolean }>): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		for (const { sourceId } of inbox.activities.openFor('pool')) {
			const prefix = `drain:${pool.id}:`;
			if (!sourceId.startsWith(prefix)) continue;
			const diskId = sourceId.slice(prefix.length);
			const drain = reports
				.flatMap(({ status, fresh }) => (fresh && status ? status.branches : []))
				.find((item) => item.diskId === diskId)?.drain;
			if (!drain || drain.done) continue;
			const left = `${drain.remainingEntries} ${drain.remainingEntries === 1 ? 'entry' : 'entries'} (${(drain.remainingBytes / 1048576).toFixed(1)} MiB) left`;
			inbox.activities.update('pool', sourceId, {
				status: drain.blocked.length ? 'waiting' : 'running',
				message: drain.blocked.length ? `${left}; waiting: ${drain.blocked[0]}` : left,
			});
		}
	}

	/** Fail a create or update whose members have not all started its generation in time; pool state is untouched. */
	private expireRollouts(now: number, names: Map<string, string>): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		for (const pool of this.rows()) {
			const opened = this.openRollouts(pool.id);
			if (!opened.length) continue;
			const members = this.members(pool.id);
			for (const open of opened) {
				// The activity's own start time: the pool row has no per-generation timestamp.
				const started = this.ctx.sqlite
					.query<{ created_at: number }, [string]>("SELECT created_at FROM activities WHERE source = 'pool' AND source_id = ?")
					.get(open.sourceId)?.created_at;
				if (started === undefined || now - started < POOL_ROLLOUT_TIMEOUT_MS) continue;
				const behind = members.filter((member) => {
					const status = statusOf(member);
					return !(member.statusAt !== null && now - member.statusAt <= STALE_MS && status?.state === 'running' && status.generation >= open.generation);
				});
				if (!behind.length) continue;
				inbox.activities.update('pool', open.sourceId, {
					status: 'failed',
					progress: { done: members.length - behind.length, total: members.length },
					error: `Not every member started generation ${open.generation} within ${POOL_ROLLOUT_TIMEOUT_MS / 60_000} min: ${behind.map((member) => names.get(member.nodeId) ?? member.nodeId).join(', ')}.`,
				});
			}
		}
	}

	private view(row: PoolRow, nodeRows?: NodeRow[], diskRows?: DiskRow[]): PoolView {
		const nodeById = new Map((nodeRows ?? this.ctx.db.select().from(nodes).all()).map((node) => [node.id, node]));
		const diskById = new Map((diskRows ?? this.ctx.db.select().from(disks).all()).map((disk) => [disk.id, disk]));
		const branches = this.ctx.db.select().from(diskPoolBranches).where(eq(diskPoolBranches.poolId, row.id)).all();
		const now = this.ctx.now();
		const memberRows = this.members(row.id);
		const reports = memberRows.map((member) => ({ member, status: statusOf(member), fresh: member.statusAt !== null && now - member.statusAt <= STALE_MS }));
		const acting = actingOf(reports) ?? row.actingNodeId ?? memberRows.find((member) => member.role === 'primary')?.nodeId ?? null;
		const members: PoolMemberView[] = memberRows
			.sort((a, b) => roleOrder(a.role) - roleOrder(b.role) || a.nodeId.localeCompare(b.nodeId))
			.map((member) => ({
				nodeId: member.nodeId,
				nodeName: nodeById.get(member.nodeId)?.name ?? member.nodeId,
				role: member.role,
				mode: member.mode,
				network: member.network,
				address: this.members(row.id).length > 1 ? this.memberAddress(row, member.nodeId, row.port, nodeById) : null,
				disks: branches
					.filter((branch) => branch.nodeId === member.nodeId)
					.flatMap((branch) => {
						const disk = diskById.get(branch.diskId);
						const reported = statusOf(member)?.branches.find((item) => item.diskId === branch.diskId);
						return disk
							? [
									{
										id: disk.id,
										name: disk.name,
										tier: disk.tier,
										totalBytes: disk.sizeBytes,
										freeBytes: disk.freeBytes,
										draining: branch.draining,
										drain: branch.draining ? (reported?.drain ?? null) : null,
									},
								]
							: [];
					}),
				status: statusOf(member),
				statusAt: member.statusAt ? new Date(member.statusAt).toISOString() : null,
				acting: member.nodeId === acting,
			}));
			const witness = witnessOf(row);
			const voter = witness
				? reports.find(({ member }) => member.nodeId === acting)?.status?.voters.find((item) => item.nodeId === externalWitnessPeerId(witness.name))
				: undefined;
			const externalWitness: PoolExternalWitnessView | null = witness
				? { name: witness.name, host: witness.host, address: joinHostPort(witness.host, row.port), lastOkAt: voter?.lastOkAt ?? null, error: voter?.error ?? null }
				: null;
			const graceMs = this.ctx.cluster.get().failover.graceSeconds * 1000;
			const pending = this.pendingFailover(row, now, (nodeId) => this.silentFor(nodeId, now) >= graceMs);
		const benches = this.ctx.db
			.select()
			.from(diskPoolBenches)
			.where(eq(diskPoolBenches.poolId, row.id))
			.orderBy(desc(diskPoolBenches.createdAt))
			.limit(10)
			.all()
			.map(benchView);
		return {
			id: row.id,
			name: row.name,
			tier: row.tier,
			state: row.state,
			message: row.message,
			mountPath: `${POOL_MOUNT_ROOT}/${row.name}`,
			version: row.version,
			upgradeTo: compareVersions(this.options.version, row.version) > 0 ? this.options.version : null,
			tiering: tieringOf(row),
			minFreeGb: row.minFreeGb,
			members,
			diskId: row.diskId,
			diskNodeId: row.diskId ? (diskById.get(row.diskId)?.nodeId ?? null) : null,
			externalWitness,
			failover: pending
				? {
						fromNodeId: pending.from,
						fromNodeName: nodeById.get(pending.from)?.name ?? pending.from,
						toNodeId: pending.to,
						toNodeName: nodeById.get(pending.to)?.name ?? pending.to,
						automatic: this.ctx.cluster.get().failover.enabled,
					}
				: null,
			benches,
			createdAt: new Date(row.createdAt).toISOString(),
		};
	}

	private rows(): PoolRow[] {
		return this.ctx.db.select().from(diskPools).all().sort((a, b) => a.name.localeCompare(b.name));
	}

	private members(poolId: string): MemberRow[] {
		return this.ctx.db.select().from(diskPoolMembers).where(eq(diskPoolMembers.poolId, poolId)).all();
	}

	private byId(id: string): PoolRow | null {
		return this.ctx.db.select().from(diskPools).where(eq(diskPools.id, id)).get() ?? null;
	}

	private requireRow(idOrName: string): PoolRow {
		const row = this.byId(idOrName) ?? this.ctx.db.select().from(diskPools).where(eq(diskPools.name, idOrName)).get();
		if (!row) throw new NotFoundError(`Pool ${idOrName}`);
		return row;
	}

	private assertEnabled(): void {
		if (!this.enabled())
			throw new ConflictError('Disk pools are off on this install. A platform owner can turn on "Disk pools" in System → Environment → Switches.');
	}

	private assertRead(principal: Principal): void {
		if (this.ctx.platformIam.allows(principal, 'platform:read')) return;
		this.ctx.iam.require(principal, 'storage:read', { type: 'platform' });
	}

	private assertWrite(principal: Principal): void {
		if (this.ctx.platformIam.allows(principal, 'platform:storage')) return;
		this.ctx.iam.require(principal, 'storage:update', { type: 'platform' });
	}
}

interface MemberPlan {
	node: NodeRow;
	role: MemberRow['role'];
	mode: MemberRow['mode'];
	network: MemberRow['network'];
	disks: DiskRow[];
	/** Disks leaving this member: drained first (POOLFS §3.4.1). */
	draining: DiskRow[];
}

/** A pool whose lease holder is not the node its disk row is on (§7.6). */
interface PoolFailover {
	pool: PoolRow;
	disk: DiskRow;
	from: string;
	to: string;
}

/** What following a failover moved. */
export interface PoolMoveReport {
	from: string;
	to: string;
	databases: string[];
	storage: string[];
	queues: string[];
	volumes: string[];
	workloads: number;
	/** What stayed, and why. */
	skipped: string[];
}

function describeMove(report: PoolMoveReport): string {
	const parts = [
		...report.databases.map((name) => `database ${name}`),
		...report.storage.map((name) => `object storage ${name}`),
		...report.queues.map((name) => `queue ${name}`),
		...(report.volumes.length ? [`${report.volumes.length} app volume${report.volumes.length === 1 ? '' : 's'}`] : []),
		...(report.workloads ? [`${report.workloads} app cop${report.workloads === 1 ? 'y' : 'ies'}`] : []),
	];
	return parts.length ? parts.join(', ') : 'nothing stored on it';
}

/** The member whose fresh report says it holds the lease (highest epoch wins), or null. */
function actingOf(reports: Array<{ member: MemberRow; status: PoolStatus | null; fresh: boolean }>): string | null {
	return (
		reports
			.filter(({ member, status, fresh }) => member.role !== 'witness' && fresh && status?.state === 'running' && status.role === 'primary')
			.sort((a, b) => (b.status?.epoch ?? 0) - (a.status?.epoch ?? 0))[0]?.member.nodeId ?? null
	);
}

function witnessOf(row: Pick<PoolRow, 'witnessName' | 'witnessHost'>): PoolExternalWitness | null {
	return row.witnessName && row.witnessHost ? { name: row.witnessName, host: row.witnessHost } : null;
}

function joinHostPort(host: string, port: number): string {
	return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

function planKey(plan: MemberPlan[]): string {
	return JSON.stringify(
		plan
			.map((member) => ({
				nodeId: member.node.id,
				role: member.role,
				mode: member.mode,
				network: member.network,
				disks: member.disks.map((disk) => disk.id).sort(),
				draining: member.draining.map((disk) => disk.id).sort(),
			}))
			.sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
	);
}

/** Zod errors as a ValidationError the dashboard and API show as-is. */
function parseInput<T>(schema: { safeParse(raw: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } }, raw: unknown): T {
	const parsed = schema.safeParse(raw);
	if (parsed.success) return parsed.data;
	const issue = parsed.error.issues[0];
	const where = issue?.path.length ? `${issue.path.map(String).join('.')}: ` : '';
	throw new ValidationError(`${where}${issue?.message ?? 'Invalid pool settings.'}`);
}

function assertWatermarks(tiering: PoolTiering): void {
	if (tiering.fastLowWatermark >= tiering.fastHighWatermark)
		throw new ValidationError('The fast disks\' low fill mark must be below the high one (for example 70% and 85%).');
}

/** Who an activity says started it: the person, else the system. */
function poolActor(principal: Principal): { type: 'user' | 'system'; id?: string } {
	return principal.userId ? { type: 'user', id: principal.userId } : { type: 'system' };
}

/** One line of a finished speed test's numbers for its activity. */
function benchSummary(kind: string, result: PoolBenchResult): string {
	const round = (value: number | null, digits = 0) => (value === null ? '—' : value.toFixed(digits));
	if (kind === 'disk')
		return `Write ${round(result.seqWriteMBps)} MB/s · read ${round(result.seqReadMBps)} MB/s · ${round(result.randReadIops)} IOPS · flush p99 ${round(result.flushP99Ms, 1)} ms`;
	return `Up ${round(result.uploadGbps, 2)} Gbit/s · down ${round(result.downloadGbps, 2)} Gbit/s · RTT p50 ${round(result.rttP50Ms, 2)} ms`;
}

function statusOf(member: MemberRow): PoolStatus | null {
	const parsed = poolStatusSchema.safeParse(parseJson<unknown>(member.statusJson, null));
	return parsed.success ? parsed.data : null;
}

function tieringOf(row: PoolRow): PoolTiering {
	const parsed = poolTieringSchema.safeParse(parseJson<unknown>(row.tieringJson, null));
	return parsed.success ? parsed.data : DEFAULT_POOL_TIERING;
}

function benchView(row: BenchRow): PoolBenchView {
	const parsed = poolBenchResultSchema.safeParse(parseJson<unknown>(row.resultJson, null));
	return {
		id: row.id,
		kind: row.kind,
		fromNodeId: row.fromNodeId,
		toNodeId: row.toNodeId,
		status: row.status,
		result: parsed.success ? (parsed.data as PoolBenchResult) : null,
		error: row.error,
		createdAt: new Date(row.createdAt).toISOString(),
		finishedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
	};
}

/** The IP literal peers dial for `node` on `network`, or null. Never a hostname. */
export function hostFor(node: Pick<NodeRow, 'privateAddress' | 'lanEndpoint'>, network: MemberRow['network']): string | null {
	const raw = network === 'overlay' ? node.privateAddress : node.lanEndpoint;
	if (!raw) return null;
	let host = raw.trim().split('/')[0]!;
	const bracketed = /^\[([0-9A-Fa-f:.]+)\](?::\d+)?$/.exec(host);
	if (bracketed) host = bracketed[1]!;
	else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(host)) host = host.slice(0, host.lastIndexOf(':'));
	if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && host.split('.').every((octet) => Number(octet) <= 255)) return host;
	if (host.includes(':') && /^[0-9A-Fa-f:.]+$/.test(host)) return host;
	return null;
}

function roleOrder(role: MemberRow['role']): number {
	return role === 'primary' ? 0 : role === 'replica' ? 1 : 2;
}

function compareVersions(a: string, b: string): number {
	const left = /^(\d+)\.(\d+)\.(\d+)/.exec(a);
	const right = /^(\d+)\.(\d+)\.(\d+)/.exec(b);
	if (!left || !right) return 0;
	for (let index = 1; index <= 3; index += 1) {
		const diff = Number(left[index]) - Number(right[index]);
		if (diff !== 0) return diff > 0 ? 1 : -1;
	}
	return 0;
}

