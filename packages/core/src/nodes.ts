import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { featureFlagsForGate, gateDesiredState, nodeHasCapability } from './capability-gate';
import { featureEnabled } from './config.ts';
import { firstIngress, ingressNodeIds, isIngressNode, nodeRoles } from './ingress.ts';
import type { FleetNode } from './desired-state/context.ts';
import {
	appVolumes,
	databaseStudioSessions,
	databases,
	nodeJoinTokens,
	shareMounts,
	nodes,
	projects,
	storageInstances,
	nodeCertificates,
	serviceEndpoints,
	workloads,
	nodes as nodesTable,
} from '@yoal/db';
import {
	HA_WORKER_ROLES,
	compareSemver,
	parseSemver,
	nodeHardwareSchema,
	nodeLabelsSchema,
	nodeMaintenanceRequestSchema,
	nodeTaintsSchema,
	nodeRoleSchema,
	nodeStorageStatusSchema,
	nodeUpdateSchema,
	nodeZoneSchema,
	type DesiredState,
	type NodeHardware,
	type NodeNetworkMode,
	type ServiceProvider,
	type NodeIdentityCertificate,
	type NodeRole,
	type WireguardState,
	DEFAULT_OVERLAY_CIDR,
	DEFAULT_WG_MTU,
	DEFAULT_WG_PORT,
	wireguardPublicKeySchema,
	wireguardStatusSchema,
	edgeStatusSchema,
	type EdgeStatus,
	type WireguardStatus,
	type NodeStorage,
	type NodeStorageStatus,
	type Heartbeat,
	type NodeUpdate,
	type NodeUpdateTask,
	type NodeDrainReport,
	type NodeMaintenanceRequest,
	type NodeMaintenanceView,
	type NodeTaint,
	type ControlRollbackTask,
	type Principal,
	type PlatformPermission,
	IDENTITY_CAPABILITY,
	AGENT_DATAPLANE_CAPABILITY,
	DB_CONSUMER_DISCOVERY_CAPABILITY,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	MEMBER_RPC_DEFAULT_PORT,
	selectIdentityNode,
	KUBERNETES_CAPABILITY,
	RELEASE_PHASE_CAPABILITY,
	OFFLINE_DRILL_CAPABILITY,
	DIRECT_UPLOADS_CAPABILITY,
	WG_MESH_CAPABILITY,
	WG_SUBNETS_CAPABILITY,
	machineSubnetFor,
	DEFAULT_REGION,
	regionOf,
	resolvedSpread,
	zoneRegionIssue,
	type ReplicaSpread,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, UnauthorizedError, ValidationError } from './errors.ts';
import { assertRegionWrites } from './region-gate.ts';
import { allocateOverlayAddress, buildWireguardState, type OverlayGraphOptions, type OverlayNode } from './overlay.ts';
import { observedEndpoints, overlayHosts } from './overlay-mesh.ts';
import { newId, randomToken, sha256Hex, parseJson } from './util.ts';
import { assertJoinKeyFree, assertJoinTokenUnused } from './node-join.ts';
import { IDENTITY_NODE_SETTING, identityDesiredForNode } from './identity-desired.ts';
import { DesiredStateContext } from './desired-state/context.ts';
import { RouteState } from './desired-state/routes.ts';
import { EnvironmentRouteState } from './desired-state/environment-routes.ts';
import { ReleaseState } from './desired-state/releases.ts';
import { EndpointState } from './desired-state/endpoints.ts';
import { DatabaseState } from './desired-state/databases.ts';
import { IngressState } from './desired-state/ingress.ts';
import { ControlState } from './desired-state/control.ts';

const JOIN_TTL_MS = 60 * 60 * 1000;

/**
 * An agent is offline after 30 s without a heartbeat (DESIGN §9). The alert delay is a platform
 * policy (`nodeAlertMinutes`, Alerts → System alerts).
 */
export const OFFLINE_AFTER_MS = 30_000;

export interface UnhealthyNode {
	nodeId: string;
	name: string;
	reason: 'no_heartbeat' | 'caddy_down';
	/** Known for `no_heartbeat`; `caddy_down` nodes still heartbeat, so the caller tracks it. */
	offlineForMs: number | null;
}

export interface NodeView {
	id: string;
	name: string;
	mode: string;
	status: string;
	publicAddress: string | null;
	version: string | null;
	agentVersion: string | null;
	lastHeartbeatAt: string | null;
	stats: unknown;
	/** True when this node's Builder may claim git-build jobs (D45, D47). */
	canBuild: boolean;
	/** `yoal-workloads.slice` memory budget, in MB (D42). */
	sliceMemoryMb: number;
	/** `yoal-workloads.slice` CPUWeight. */
	sliceCpuWeight: number;
	/** Requested storage locations (`null` = install default) and what the node last reported (D48). */
	storage: NodeStorage & { status: NodeStorageStatus | null };
	/** Failure domain (CLUSTERING §3.2). */
	zone: string;
	/** The region the zone belongs to (HA-PLAN H26); `default` unless an operator named one. */
	region: string;
	/** Set only by a forced region change: what it affected (HA-PLAN H26). */
	warnings?: string[];
	/** What the node may run; derived from mode/can_build when roles_json is null. */
	roles: NodeRole[];
	/** Operator labels. */
	labels: Record<string, string>;
	/** Operator labels plus derived `yoal.io/*` facts. */
	derivedLabels: Record<string, string>;
	/** Placement taints (D454): `NoSchedule` keeps new work off unless it tolerates them. */
	taints: NodeTaint[];
	/**
	 * Maintenance mode while it is on (D452): no new placements, node alerts suppressed, rollout
	 * waves skip the node. Unlike a drain nothing moves. null when off (or past its end time).
	 */
	maintenance: NodeMaintenanceView | null;
	/** Hardware facts plus the labels derived from them. */
	hardware: NodeHardware | null;
	hardwareAt: string | null;
	hardwareError: string | null;
	/** LAN address for direct peering inside one zone (C1). */
	lanEndpoint: string | null;
	/** The private network this node shares with others, for direct peering across zones and roles (D215). */
	privateNetwork: string | null;
	/** CPU reservation budget in millis; null means no explicit cap. */
	cpuBudgetMillis: number | null;
	/** Managed overlay address (C1); null on external nodes. */
	privateAddress: string | null;
	networkMode: NodeNetworkMode;
	/** Public key only; the private key never leaves the node. */
	wgPublicKey: string | null;
	wgEndpoint: string | null;
	wgListenPort: number | null;
	wireguardStatus: WireguardStatus | null;
	wireguardStatusAt: string | null;
	certificateFingerprint: string | null;
	certificateExpiresAt: string | null;
	/** Capabilities from the last heartbeat (`nodeCapabilities`); empty for older agents. */
	capabilities: string[];
	/** The last edge report (D442): Caddy validate/reload, groups, served certificates; null for older agents. */
	edge: EdgeStatus | null;
	edgeAt: string | null;
	/** Outstanding or failed dashboard update (D99); null when none. */
	update: NodeUpdateView | null;
	createdAt: string;
}

export interface NodeUpdateView {
	version: string;
	requestedAt: string | null;
	/** `pending` until the agent reports `version`; `failed` once the node reported an error. */
	status: 'pending' | 'failed';
	error: string | null;
}

/** A requested node update counts as stale (shown as "no response") after this long. */
export const NODE_UPDATE_STALE_MS = 15 * 60 * 1000;

/** Desired-state reconciliation for nodes (DESIGN §3.3, D23). Agents pull; the control plane never pushes. */
export class NodeService {
	constructor(private readonly ctx: CoreContext) {}

	view(
		row: typeof nodesTable.$inferSelect,
		certificate?: typeof nodeCertificates.$inferSelect | null,
	): NodeView {
		const hardware = hardwareFor(row.hardwareJson);
		const labels = labelsFor(row.labelsJson);
		const cert =
			certificate === undefined
				? this.ctx.db.select().from(nodeCertificates).where(eq(nodeCertificates.nodeId, row.id)).get()
				: certificate;
		return {
			id: row.id,
			name: row.name,
			mode: row.mode,
			status: row.status,
			publicAddress: row.publicAddress,
			version: row.version,
			agentVersion: row.agentVersion,
			lastHeartbeatAt: row.lastHeartbeatAt ? new Date(row.lastHeartbeatAt).toISOString() : null,
			stats: parseJson(row.statsJson, null),
			canBuild: row.canBuild,
			sliceMemoryMb: row.sliceMemoryMb,
			sliceCpuWeight: row.sliceCpuWeight,
			storage: {
				dataDir: row.storageDataDir,
				buildDir: row.storageBuildDir,
				status: storageStatus(row.storageStatusJson),
			},
			zone: row.zone,
			region: row.region ?? 'default',
			roles: rolesFor(row),
			labels,
			derivedLabels: { ...labels, ...derivedLabelsFor(hardware) },
			taints: taintsFor(row.taintsJson),
			maintenance: maintenanceFor(row, this.ctx.now()),
			hardware,
			hardwareAt: row.hardwareAt ? new Date(row.hardwareAt).toISOString() : null,
			hardwareError: row.hardwareError,
			lanEndpoint: row.lanEndpoint,
			privateNetwork: row.privateNetwork,
			cpuBudgetMillis: row.cpuBudgetMillis,
			privateAddress: row.privateAddress,
			networkMode: row.networkMode,
			wgPublicKey: row.wgPublicKey,
			wgEndpoint: row.wgEndpoint,
			wgListenPort: row.wgListenPort,
			wireguardStatus: wireguardStatusFor(row.wgStatusJson),
			wireguardStatusAt: row.wgStatusAt ? new Date(row.wgStatusAt).toISOString() : null,
			certificateFingerprint: cert?.serial ?? null,
			certificateExpiresAt: cert ? new Date(cert.expiresAt).toISOString() : null,
			capabilities: capabilities(row.capabilitiesJson),
			edge: edgeStatusFor(row.edgeStatusJson),
			edgeAt: row.edgeStatusAt ? new Date(row.edgeStatusAt).toISOString() : null,
			update: row.updateVersion
				? {
						version: row.updateVersion,
						requestedAt: row.updateRequestedAt ? new Date(row.updateRequestedAt).toISOString() : null,
						status: row.updateFailedGeneration >= row.updateGeneration ? 'failed' : 'pending',
						error: row.updateError,
					}
				: null,
			createdAt: new Date(row.createdAt).toISOString(),
		};
	}

	/**
	 * Ask a node to install the control plane's own signed release (D99). This only records desired
	 * state: the agent picks it up on its next pull and hands the version to the helper's fixed
	 * `node/update` verb, which verifies the release signature before it replaces anything. Asking
	 * again after a failure is a retry (a new generation).
	 */
	requestUpdate(principal: Principal, nodeId: string): NodeView {
		this.assertPlatformAdmin(principal, 'platform:updates');
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		const target = parseSemver(this.ctx.config.desiredAgentVersion)?.version;
		if (!target)
			throw new ConflictError(
				`The control plane's version (${this.ctx.config.desiredAgentVersion ?? 'unknown'}) is not a release version, so there is no signed release to install.`,
			);
		const running = parseSemver(node.agentVersion);
		if (running && compareSemver(running, target) >= 0)
			throw new ConflictError(`"${node.name}" already runs ${running.version}.`);
		if (!capabilities(node.capabilitiesJson).includes('node-update'))
			throw new ConflictError(
				`"${node.name}" runs an agent (${node.agentVersion ?? 'unknown version'}) that cannot update itself yet. Update it by hand once (docs/OPS.md "Updating worker nodes"); later updates work from here.`,
			);
		// An operator's request is always a fresh attempt (a retry after "no answer" must re-run).
		this.scheduleUpdate(node.id, target, { principal, fresh: true });
		const after = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		return this.view(after ?? node);
	}

	/**
	 * Record that a node should install `target` (D99), for `requestUpdate` and fleet rollouts
	 * (CLUSTERING §3.11). An update already outstanding for the same version keeps its generation, so
	 * a rollout adopting a node an operator already asked to update does not restart the attempt.
	 * Returns the generation the agent will run. `fresh` always starts a new generation.
	 */
	scheduleUpdate(
		nodeId: string,
		target: string,
		actor: { principal?: Principal; rolloutId?: string; fresh?: boolean } = {},
	): number {
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		if (!actor.fresh && node.updateVersion === target && node.updateFailedGeneration < node.updateGeneration) return node.updateGeneration;
		const now = this.ctx.now();
		const generation = node.updateGeneration + 1;
		this.ctx.db
			.update(nodes)
			.set({
				updateVersion: target,
				updateGeneration: generation,
				updateRequestedAt: now,
				updateError: null,
				updatedAt: now,
			})
			.where(eq(nodes.id, nodeId))
			.run();
		this.ctx.audit.record({
			...(actor.principal ? { principal: actor.principal } : {}),
			action: 'node.update_agent',
			resource: 'node',
			resourceId: nodeId,
			args: {
				from: node.agentVersion,
				to: target,
				generation,
				...(actor.rolloutId ? { rolloutId: actor.rolloutId } : {}),
			},
			result: 'ok',
		});
		this.bump();
		// An operator's own update is a job in the notification centre (docs/NOTIFICATIONS.md §2.5);
		// a rollout's nodes are steps of the rollout's activity instead.
		if (actor.principal && !actor.rolloutId)
			this.ctx.inbox?.activities.track({
				source: 'node-update',
				sourceId: `${nodeId}:${generation}`,
				kind: 'node.update',
				title: `Update ${node.name} to v${target}`,
				orgId: null,
				visibility: 'platform',
				status: 'running',
				message: 'Waiting for the agent to pick it up…',
				subject: { kind: 'node', id: nodeId, label: node.name },
				actor: { type: 'user', id: actor.principal.userId },
				href: '/nodes',
			});
		return generation;
	}

	/** Move an operator-requested node update's activity to its result (no-op for rollout nodes). */
	private settleUpdateActivity(node: typeof nodesTable.$inferSelect, generation: number, error: string | null): void {
		const sourceId = `${node.id}:${generation}`;
		const state = this.ctx.inbox?.activities.stateOf('node-update', sourceId);
		if (!state || state.finished) return;
		this.ctx.inbox!.activities.update('node-update', sourceId, {
			status: error ? 'failed' : 'succeeded',
			message: error ? null : `${node.name} runs v${node.updateVersion}.`,
			error,
		});
	}

	/** The update this node should run now, or null (none requested, done, or already failed). */
	private updateTaskFor(node: typeof nodesTable.$inferSelect): NodeUpdateTask | null {
		if (!node.updateVersion || node.updateFailedGeneration >= node.updateGeneration) return null;
		return {
			generation: node.updateGeneration,
			version: node.updateVersion,
			repo: this.ctx.config.releaseRepo ?? 'KieranHolroyd/yoal',
		};
	}

	/**
	 * Settle an outstanding update from a heartbeat: the reported version proves success; a failure
	 * report for the current generation stops the task until an operator retries.
	 */
	private settleUpdate(
		node: typeof nodesTable.$inferSelect,
		agentVersion: string,
		result: Heartbeat['nodeUpdateResult'],
	): Partial<typeof nodesTable.$inferInsert> {
		if (!node.updateVersion) return {};
		const running = parseSemver(agentVersion);
		if (running && compareSemver(running, node.updateVersion) >= 0) {
			this.ctx.audit.record({
				action: 'node.update_agent.done',
				resource: 'node',
				resourceId: node.id,
				args: { version: running.version, generation: node.updateGeneration },
				result: 'ok',
			});
			this.settleUpdateActivity(node, node.updateGeneration, null);
			return { updateVersion: null, updateError: null, updateRequestedAt: null };
		}
		if (
			result &&
			result.generation === node.updateGeneration &&
			node.updateFailedGeneration < node.updateGeneration
		) {
			this.ctx.audit.record({
				action: 'node.update_agent.done',
				resource: 'node',
				resourceId: node.id,
				args: { version: node.updateVersion, generation: result.generation },
				result: 'error',
				error: result.error,
			});
			this.settleUpdateActivity(node, result.generation, result.error);
			return { updateFailedGeneration: result.generation, updateError: result.error };
		}
		return {};
	}

	/**
	 * Platform-only: nodes and Caddy are global (DESIGN §6.2). Platform IAM decides the
	 * `platform:*` permission (IAM.md I24); the service keeps the pre-I8 admin flag as the fallback
	 * until bindings are seeded, and D129's session-only rule for `platform-admin`.
	 */
	private assertPlatformAdmin(
		principal: Principal,
		permission: PlatformPermission = 'platform:nodes',
	): void {
		if (this.ctx.platformIam.allows(principal, permission)) return;
		throw new CoreError(
			'forbidden',
			principal.platformAdmin
				? 'Fleet changes need a platform admin role signed in to the dashboard (not an API key or MCP token).'
				: 'Platform admin permission required.',
			403,
		);
	}

	views(rows: ReadonlyArray<typeof nodesTable.$inferSelect>): NodeView[] {
		if (rows.length === 0) return [];
		const certs = new Map<string, typeof nodeCertificates.$inferSelect>();
		const ids = rows.map((row) => row.id);
		for (let i = 0; i < ids.length; i += 400) {
			for (const cert of this.ctx.db
				.select()
				.from(nodeCertificates)
				.where(inArray(nodeCertificates.nodeId, ids.slice(i, i + 400)))
				.all()) {
				certs.set(cert.nodeId, cert);
			}
		}
		return rows.map((row) => this.view(row, certs.get(row.id) ?? null));
	}

	list(principal: Principal): NodeView[] {
		this.assertPlatformAdmin(principal, 'platform:read');
		const rows = this.ctx.db.select().from(nodes).orderBy(desc(nodes.createdAt)).all();
		return this.views(rows);
	}

	get(nodeId: string): NodeView {
		const row = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!row) throw new NotFoundError('Node');
		return this.view(row);
	}

	/** Single-use join token, valid for one hour. Returned in clear exactly once. */
	/**
	 * `roles` are the roles a join with this token may ask for (HA Wave 5): `node.sh --roles` may
	 * request a subset and is refused for more. Without them the token allows none and the node joins
	 * with the defaults its mode implies, so a leaked token cannot make a node an ingress. Once the
	 * fleet is HA (`fleetHa`, D302) a token without roles allows `ingress,compute,data` instead and a
	 * worker joining with no `--roles` takes them; explicit roles always win. `fleetHa` comes back so
	 * a caller can warn about a join line without `--zone`.
	 */
	createJoinToken(
		principal: Principal,
		nodeName?: string,
		options: { roles?: NodeRole[]; labels?: Record<string, string>; taints?: NodeTaint[] } = {},
	): { token: string; expiresAt: string; roles: NodeRole[]; fleetHa: boolean } {
		this.assertPlatformAdmin(principal);
		const labels = options.labels && Object.keys(options.labels).length > 0 ? nodeLabelsSchema.safeParse(options.labels) : null;
		if (labels && !labels.success) throw new ValidationError(`Invalid labels: ${labels.error.issues[0]?.message ?? 'not key=value'}.`);
		const taints = options.taints && options.taints.length > 0 ? nodeTaintsSchema.safeParse(options.taints) : null;
		if (taints && !taints.success) throw new ValidationError(`Invalid taints: ${taints.error.issues[0]?.message ?? 'not key=value:Effect'}.`);
		const fleetHa = this.fleetHa();
		const explicit = options.roles === undefined ? [] : [...new Set(options.roles)];
		if (explicit.some((role) => !nodeRoleSchema.safeParse(role).success))
			throw new ValidationError('Invalid roles: use ingress, control, compute, data or build.');
		// The first machine becomes the edge with every role; the HA default is for later workers.
		const roles: NodeRole[] = explicit.length === 0 && fleetHa && this.#hasEdge() ? [...HA_WORKER_ROLES] : explicit;
		const token = randomToken(32);
		const now = this.ctx.now();
		const expiresAt = now + JOIN_TTL_MS;
		const tokenId = newId('njt_');
		this.ctx.db
			.insert(nodeJoinTokens)
			.values({
				id: tokenId,
				tokenHash: sha256Hex(token),
				nodeName: nodeName ?? null,
				createdBy: principal.userId,
				expiresAt,
				createdAt: now,
				rolesJson: roles.length > 0 ? JSON.stringify(roles) : null,
				labelsJson: labels?.success ? JSON.stringify(labels.data) : null,
				taintsJson: taints?.success ? JSON.stringify(taints.data) : null,
			})
			.run();
		this.ctx.audit.record({
			principal,
			action: 'node.join_token',
			resource: 'node',
			args: {
				nodeName,
				...(roles.length > 0 ? { roles } : {}),
				...(labels?.success ? { labels: labels.data } : {}),
				...(taints?.success ? { taints: taints.data } : {}),
			},
			result: 'ok',
		});
		// A join is an activity from the command to the first heartbeat (D315): pages that wait for
		// the new machine refresh on it instead of polling.
		this.ctx.inbox?.activities.track({
			source: 'node-join',
			sourceId: tokenId,
			kind: 'node.join',
			title: nodeName ? `Join ${nodeName}` : 'Join a machine',
			orgId: null,
			visibility: 'platform',
			status: 'waiting',
			message: 'Waiting for the machine to run the join command…',
			actor: { type: 'user', id: principal.userId },
			href: '/nodes',
			cancellable: true,
		});
		return { token, expiresAt: new Date(expiresAt).toISOString(), roles, fleetHa };
	}

	/** Cancel on a `node-join` activity withdraws its join command (D315). */
	registerActivitySource(): void {
		this.ctx.inbox?.activities.registerSource('node-join', {
			cancel: (principal, sourceId) => {
				this.revokeJoinToken(principal, sourceId);
			},
		});
	}

	/** Withdraw a join command no machine has used yet; the command stops working at once. */
	revokeJoinToken(principal: Principal, tokenId: string): void {
		this.assertPlatformAdmin(principal);
		const token = this.ctx.sqlite
			.query<{ usedAt: number | null; nodeName: string | null }, [string]>('SELECT used_at AS usedAt, node_name AS nodeName FROM node_join_tokens WHERE id = ?')
			.get(tokenId);
		if (!token) throw new NotFoundError('Join command');
		if (token.usedAt !== null) throw new ConflictError('A machine already used this join command; remove the node instead.');
		this.ctx.sqlite.run('DELETE FROM node_join_tokens WHERE id = ? AND used_at IS NULL', [tokenId]);
		this.ctx.audit.record({
			principal,
			action: 'node.join_token_revoke',
			resource: 'node',
			args: { tokenId, ...(token.nodeName ? { nodeName: token.nodeName } : {}) },
			result: 'ok',
		});
		this.ctx.inbox?.activities.update('node-join', tokenId, { status: 'cancelled', message: 'The join command was withdrawn.' });
	}

	/**
	 * D302: whether new workers default to `ingress,compute,data`. True once the Workloads plane is
	 * `ha`/`ha-dr`, or while `YOAL_FEATURE_INGRESS_SET` is on (an `install.sh --profile ha` control
	 * plane before its first `ha init`: the joins come first, and preflight counts ingress nodes).
	 */
	fleetHa(): boolean {
		const workloads = this.ctx.cluster.get().ha.planes.workloads;
		return workloads === 'ha' || workloads === 'ha-dr' || featureEnabled(this.ctx.config, 'INGRESS_SET');
	}

	#hasEdge(): boolean {
		return (this.ctx.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM nodes WHERE mode = 'edge'").get()?.n ?? 0) > 0;
	}

	/**
	 * `yoal agent join` consumes a one-time token and receives the node's long-lived token.
	 * The first node becomes the edge; later nodes are workers.
	 */
	join(input: {
		token: string;
		name: string;
		publicAddress?: string;
		version?: string;
		networkMode?: 'yoal' | 'external';
		wireguardPublicKey?: string;
		/** `node.sh --zone` / `install.sh --zone` (HA Wave 5); absent is `default`. */
		zone?: string;
		/** `node.sh --roles` (HA Wave 5); absent keeps the roles the node's mode implies. */
		roles?: NodeRole[];
		/** `--labels` / `--taints` (D454), merged over the token's: the join's own win per key. */
		labels?: Record<string, string>;
		taints?: NodeTaint[];
	}): {
		nodeId: string;
		token: string;
		controlUrl: string;
		mode: 'edge' | 'worker';
		wireguard?: WireguardState;
	} {
		// A used token or a key another node holds is a 409 that says why, not a 500 (F11).
		assertJoinTokenUnused(this.ctx, input);
		const tokenHash = sha256Hex(input.token);
		const join = this.ctx.sqlite
			.query<
				{ id: string; expiresAt: number; usedAt: number | null; rolesJson: string | null; labelsJson: string | null; taintsJson: string | null },
				[string]
			>(
				'SELECT id, expires_at AS expiresAt, used_at AS usedAt, roles_json AS rolesJson, labels_json AS labelsJson, taints_json AS taintsJson FROM node_join_tokens WHERE token_hash = ?',
			)
			.get(tokenHash);
		if (!join || join.usedAt || join.expiresAt < this.ctx.now())
			throw new UnauthorizedError('Invalid or expired join token.');
		const allowed = parseJson<string[]>(join.rolesJson, []);
		// The token says which roles a join may take; asking for more is refused before anything is spent.
		if (input.roles !== undefined && input.roles.every((role) => nodeRoleSchema.safeParse(role).success)) {
			const extra = [...new Set(input.roles)].filter((role) => !allowed.includes(role));
			if (extra.length > 0)
				throw new CoreError(
					'forbidden',
					allowed.length === 0
						? `This join token allows no roles, so it cannot request ${extra.join(', ')}. Create one that does: yoal nodes enrol --roles ${input.roles.join(',')}.`
						: `This join token allows ${allowed.join(', ')}; it does not allow ${extra.join(', ')}. Create one that does: yoal nodes enrol --roles ${input.roles.join(',')}.`,
					403,
				);
		}
		const edgeCount = this.ctx.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM nodes WHERE mode = 'edge'").get();
		const mode: 'edge' | 'worker' = (edgeCount?.n ?? 0) === 0 ? 'edge' : 'worker';
		const nodeId = newId('nod_');
		const nodeToken = randomToken(32);
		const now = this.ctx.now();
		const managed = input.networkMode === 'yoal';
		if (managed) {
			const key = input.wireguardPublicKey;
			if (!key || !wireguardPublicKeySchema.safeParse(key).success)
				throw new ValidationError('A managed overlay join needs the node\'s WireGuard public key.');
			assertJoinKeyFree(this.ctx, input);
		}
		const used = new Set(
			this.ctx.sqlite
				.query<{ address: string }, []>('SELECT private_address AS address FROM nodes WHERE private_address IS NOT NULL')
				.all()
				.map((row) => row.address),
		);
		const zone = input.zone === undefined ? null : nodeZoneSchema.safeParse(input.zone);
		if (zone && !zone.success) throw new ValidationError(`Invalid zone "${input.zone}": ${zone.error.issues[0]?.message ?? 'not a zone name'}.`);
		const roles =
			input.roles === undefined
				? null
				: input.roles.length > 0 && input.roles.every((role) => nodeRoleSchema.safeParse(role).success)
					? { success: true as const, data: input.roles }
					: null;
		if (input.roles !== undefined && !roles) throw new ValidationError('Invalid roles: use ingress, control, compute, data or build.');
		// D302: in an HA fleet a worker joining without `--roles` takes the token's roles, or
		// `ingress,compute,data` when the token names none. Other fleets keep the mode's defaults.
		const tokenRoles = allowed.filter((role): role is NodeRole => nodeRoleSchema.safeParse(role).success);
		const haDefault =
			input.roles === undefined && mode === 'worker' && this.fleetHa()
				? { success: true as const, data: tokenRoles.length > 0 ? tokenRoles : [...HA_WORKER_ROLES] }
				: null;
		const storedRoles = roles ?? haDefault;
		// D454: the token's labels and taints, then the join's own flags on top.
		const joinLabels = nodeLabelsSchema.safeParse(input.labels ?? {});
		if (!joinLabels.success) throw new ValidationError(`Invalid labels: ${joinLabels.error.issues[0]?.message ?? 'not key=value'}.`);
		const joinTaints = nodeTaintsSchema.safeParse(input.taints ?? []);
		if (!joinTaints.success) throw new ValidationError(`Invalid taints: ${joinTaints.error.issues[0]?.message ?? 'not key=value:Effect'}.`);
		const startLabels = { ...labelsFor(join.labelsJson), ...joinLabels.data };
		const startTaints = mergeTaints(taintsFor(join.taintsJson), joinTaints.data);
		// A zone belongs to one region: a new node in a zone other nodes use joins their region.
		const zoneRegion = zone
			? (this.ctx.sqlite
					.query<{ region: string }, [string]>('SELECT DISTINCT region FROM nodes WHERE zone = ?')
					.all(zone.data)
					.map((row) => row.region)[0] ?? 'default')
			: 'default';
		const privateAddress = managed ? allocateOverlayAddress(this.ctx.cluster.get().overlay.cidr, used) : null;
		if (managed && !privateAddress)
			throw new ConflictError('The overlay CIDR has no free address. Widen it before adding another node.');
		// On the overlay the edge proxies to the overlay address, and `--public-address` is the
		// underlay endpoint other nodes dial for WireGuard: two different addresses.
		const listenPort = this.ctx.cluster.get().overlay.listenPort;
		const publicAddress = managed && privateAddress ? `${privateAddress}:8080` : (input.publicAddress ?? null);
		const wgEndpoint = managed && input.publicAddress ? withPort(input.publicAddress, listenPort) : null;
		this.ctx.sqlite.transaction(() => {
			this.ctx.sqlite.run(
				`INSERT INTO nodes (
					id, name, mode, status, public_address, version, token_hash, created_at, updated_at,
					private_address, private_cidr, wg_public_key, network_mode, wg_endpoint, wg_listen_port
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				[
					nodeId,
					input.name,
					mode,
					'online',
					publicAddress,
					input.version ?? null,
					sha256Hex(nodeToken),
					now,
					now,
					privateAddress,
					managed ? this.ctx.cluster.get().overlay.cidr : null,
					managed ? input.wireguardPublicKey ?? null : null,
					managed ? 'yoal' : 'external',
					wgEndpoint,
					managed ? listenPort : null,
				],
			);
			if (zone) this.ctx.sqlite.run('UPDATE nodes SET zone = ?, region = ? WHERE id = ?', [zone.data, zoneRegion, nodeId]);
			if (storedRoles) this.ctx.sqlite.run('UPDATE nodes SET roles_json = ? WHERE id = ?', [JSON.stringify([...new Set(storedRoles.data)]), nodeId]);
			if (Object.keys(startLabels).length > 0) this.ctx.sqlite.run('UPDATE nodes SET labels_json = ? WHERE id = ?', [JSON.stringify(startLabels), nodeId]);
			if (startTaints.length > 0) this.ctx.sqlite.run('UPDATE nodes SET taints_json = ? WHERE id = ?', [JSON.stringify(startTaints), nodeId]);
			this.ctx.sqlite.run('UPDATE node_join_tokens SET used_at = ?, used_by_node_id = ? WHERE id = ?', [now, nodeId, join.id]);
		})();
		this.ctx.audit.record({
			action: 'node.join',
			resource: 'node',
			resourceId: nodeId,
			args: {
				name: input.name,
				mode,
				...(zone ? { zone: zone.data } : {}),
				...(storedRoles ? { roles: storedRoles.data } : {}),
				...(Object.keys(startLabels).length > 0 ? { labels: startLabels } : {}),
				...(startTaints.length > 0 ? { taints: startTaints } : {}),
			},
			result: 'ok',
		});
		this.ctx.inbox?.activities.update('node-join', join.id, {
			title: `Join ${input.name}`,
			status: 'running',
			message: 'Enrolled, waiting for the first heartbeat…',
			cancellable: false,
			subject: { kind: 'node', id: nodeId, label: input.name },
		});
		this.bump();
		return {
			nodeId,
			token: nodeToken,
			controlUrl: this.ctx.config.platformOrigin,
			mode,
			...(managed
				? {
						wireguard: (() => {
							const graph = this.overlayGraph();
							return buildWireguardState(nodeId, graph.nodes, graph.cidr, graph.options);
						})(),
					}
				: {}),
		};
	}

	authenticate(token: string): typeof nodesTable.$inferSelect {
		const row = this.ctx.db.select().from(nodes).where(eq(nodes.tokenHash, sha256Hex(token))).get();
		if (!row) throw new UnauthorizedError('Unknown node token');
		return row;
	}

	/**
	 * `agentTimeMs` is the agent's clock when it sent the heartbeat (the `x-yoal-agent-time` header,
	 * HA Wave 5): the `clocks` preflight check compares it with this control plane's. Optional: an
	 * older agent does not send it.
	 */
	heartbeat(token: string, input: Heartbeat, agentTimeMs?: number): { ok: true; desiredStateVersion: number } {
		const node = this.authenticate(token);
		if (node.id !== input.nodeId) throw new UnauthorizedError('Node id does not match token');
		const now = this.ctx.now();
		const workloadIds = input.workloads?.map((item) => item.id) ?? [];

		// Batch all synchronous SQLite mutations from a heartbeat into one atomic WAL transaction
		// instead of 15–40 separate autocommit transactions every 10 s per node.
		const desiredStateVersion = this.ctx.sqlite.transaction(() => {
			if (agentTimeMs !== undefined) this.ctx.haDoctor.recordClock(node.id, agentTimeMs, now);
			this.storeCertificate(node.id, input.nodeCertificate, now);
			// A node that advertises `endpoints-gateway` sends its CSR here; only the public request
			// travels and the install CA signs it (HA-PLAN H24 "Trust").
			if (input.nodeCsr && featureEnabled(this.ctx.config, 'ENDPOINTS_GATEWAY') && (input.capabilities ?? []).includes(ENDPOINTS_GATEWAY_CAPABILITY)) {
				try {
					this.ctx.nodeCa.signCsr(node.id, input.nodeCsr);
				} catch (cause) {
					console.error(`[nodes] refused the certificate request from ${node.name}:`, (cause as Error).message);
				}
			}
			// A node moved onto the overlay after it joined (`adoptOverlay`) has an address but no key
			// until its helper reports one. Only the first key is taken: a different key later is a
			// re-key the operator must do by re-adopting, not something a heartbeat may change.
			const adoptedKey =
				node.networkMode !== 'external' && !node.wgPublicKey && input.wireguardPublicKey ? input.wireguardPublicKey : null;
			// The container networks this node serves endpoints on (D522). Absent means "not looked yet",
			// except from an agent that no longer declares the capability: it serves none.
			const servesNetworks = (input.capabilities ?? []).includes(ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY);
			const gatewayNetworks = !servesNetworks
				? null
				: input.gatewayNetworks
					? JSON.stringify([...new Set(input.gatewayNetworks)].sort())
					: node.gatewayNetworksJson;
			const settled = this.settleUpdate(node, input.agentVersion, input.nodeUpdateResult);
			this.ctx.platformRollbacks?.report(node.id, input.controlRollbackResult);
			this.ctx.db
				.update(nodes)
				.set({
					// Draining is an operator decision; the agent's liveness report must not undo it.
					status: node.status === 'draining' ? 'draining' : input.status,
					agentVersion: input.agentVersion,
					// An agent that predates capabilities declares none, so work it would ignore is refused.
					capabilitiesJson: JSON.stringify(input.capabilities ?? []),
					// Ingress drift (HA-PLAN W6): the applied version, and when it last changed rather than
					// every heartbeat, so "behind for two minutes" survives a control-plane restart.
					actualStateVersion: input.actualStateVersion,
					actualStateAt:
						node.actualStateVersion === input.actualStateVersion ? node.actualStateAt : now,
					...hardwarePatch(input.hardware, now),
					...wireguardStatusPatch(input.wireguard, now),
					...(adoptedKey ? { wgPublicKey: adoptedKey } : {}),
					...settled,
					lastHeartbeatAt: now,
					statsJson: input.stats ? JSON.stringify(input.stats) : node.statsJson,
					storageStatusJson: input.storage ? JSON.stringify(input.storage) : node.storageStatusJson,
					agentPlaneJson: input.agentPlane ? JSON.stringify(input.agentPlane) : node.agentPlaneJson,
					gatewayNetworksJson: gatewayNetworks,
					// The edge report (D442) replaces the last one; an older agent sends none and keeps NULL.
					...(input.edge ? { edgeStatusJson: JSON.stringify(input.edge), edgeStatusAt: now } : {}),
					updatedAt: now,
				})
				.where(eq(nodes.id, node.id))
				.run();
			// The fleet certificate fingerprint this ingress serves (HA-PLAN H20, W7). Ignored while
			// `SHARED_CERTIFICATES` is off, so the single-node install reports nothing new.
			if (input.certificateFingerprint !== undefined)
				this.ctx.certificates.report(node.id, input.certificateFingerprint);
			// Control-plane HA (W9): a control node's last role/epoch/lease, recorded on the primary.
			if (input.control) this.ctx.controlPlane.report({ ...input.control, nodeId: node.id });
			// Every peer's desired state now carries this node's key.
			if (adoptedKey) this.bump();
			// Container apps here move to the gateway, or back to the direct route.
			if (gatewayNetworks !== node.gatewayNetworksJson) this.bump();
			// Mesh mode (§4.7): a fresh `wg show` may prove or break a direct pair.
			if (input.wireguard) this.ctx.overlayMesh?.evaluate(now);
			if (input.workloads?.length) {
				this.ctx.workloads.applyHeartbeat(node.id, input.workloads, input.actualStateVersion);
				this.ctx.scaling.applyUsage(node.id, input.workloads);
				this.ctx.databases.applyHeartbeat(node.id, input.workloads);
				this.ctx.storage.applyHeartbeat(node.id, input.workloads);
				this.ctx.brokers.applyHeartbeat(node.id, input.workloads);
				this.ctx.ai.applyHeartbeat(node.id, input.workloads);
				this.ctx.kubernetes.applyHeartbeat(node.id, input.workloads);
				this.ctx.registry.applyHeartbeat(node.id, input.workloads);
				this.ctx.cloudShells.applyHeartbeat(node.id, input.workloads, input.actualStateVersion);
				this.ctx.databaseReplicas.applyWorkloadReports(node.id, input.workloads);
			}
			// Release-phase reports (H25): an outcome closes a run's lease; the edge's own counters are
			// what the canary judge reads, never ClickHouse (H28).
			if (input.releaseCommandResults?.length)
				this.ctx.releaseCommands.recordResults(node.id, input.releaseCommandResults);
			if (input.upstreamCounters?.length)
				this.ctx.workloads.recordUpstreamCounters(node.id, input.upstreamCounters);
			if (input.mailStatus) this.ctx.email.diagnosis.reportMailStatus(node.id, input.agentVersion, input.mailStatus);
			// Public database listeners and their refusals (D241); a bad report never fails the beat.
			if (input.publicDatabases !== undefined || input.publicDatabaseEvents?.length)
				try {
					this.ctx.databasePublicAccess.ingestHeartbeat(node.id, input.publicDatabases, input.publicDatabaseEvents);
				} catch (error) {
					console.error('[heartbeat] public database report:', error);
				}
			if (input.databaseReplication?.length)
				this.ctx.databaseReplicas.applyReplicationReports(node.id, input.databaseReplication);
			if (input.databaseReplicaRewindResults?.length)
				this.ctx.databaseReplicas.applyRewindResults(node.id, input.databaseReplicaRewindResults);
			// W10: member roles, sync steps and switchover drain/resume outcomes.
			if (input.databaseMembers?.length) this.ctx.databaseMembers.applyMemberReports(node.id, input.databaseMembers);
			if (input.databaseBackupResults?.length)
				this.ctx.databases.applyBackupResults(node.id, input.databaseBackupResults);
			if (input.databasePitrResults?.length)
				this.ctx.databases.applyPitrResults(node.id, input.databasePitrResults);
			if (input.databaseRotationResults?.length)
				this.ctx.databases.applyRotationResults(node.id, input.databaseRotationResults);
			if (input.databaseCredentialResults?.length)
				this.ctx.databases.applyCredentialResults(node.id, input.databaseCredentialResults);
			if (input.databaseStudioPrincipalResults?.length)
				this.ctx.databaseStudio.principals.applyResults(node.id, input.databaseStudioPrincipalResults);
			if (input.databasePoolerRestarted?.length)
				this.ctx.databases.applyPoolerRestarted(node.id, input.databasePoolerRestarted);
			if (input.databaseTls?.length) this.ctx.databases.applyTlsReport(node.id, input.databaseTls);
			if (input.purgedDatabases?.length) {
				this.ctx.databases.applyPurged(node.id, input.purgedDatabases);
				this.ctx.moves.onPurged(node.id, input.purgedDatabases);
				this.ctx.databaseReplicas.applyPurged(node.id, input.purgedDatabases);
			}
			if (input.purgedStorage?.length) this.ctx.storage.applyPurged(node.id, input.purgedStorage);
			if (input.purgedBrokers?.length) this.ctx.brokers.applyPurged(node.id, input.purgedBrokers);
			if (input.purgedAiServers?.length) this.ctx.ai.applyPurged(node.id, input.purgedAiServers);
			if (input.aiModelCache) this.ctx.ai.applyModelCache(node.id, input.aiModelCache);
			if (input.purgedKubernetes?.length) this.ctx.kubernetes.applyPurged(node.id, input.purgedKubernetes);
			if (input.purgedCloudShells?.length) this.ctx.cloudShells.applyPurged(node.id, input.purgedCloudShells);
			if (input.kubernetesStatus?.length) this.ctx.kubernetes.ingestStatus(node.id, input.kubernetesStatus);
			this.ctx.kubernetes.applyComponentReport(node.id, input.kubernetes);
			if (input.kubernetesBackupResults?.length) this.ctx.kubernetes.applyBackupResults(node.id, input.kubernetesBackupResults);
			if (input.kubernetesComponentResult) this.ctx.kubernetes.applyComponentResult(node.id, input.kubernetesComponentResult);
			if (input.appVolumeUsage?.length) this.ctx.appVolumes.lifecycle.applyUsage(node.id, input.appVolumeUsage);
			if (input.appVolumeTaskResults?.length)
				this.ctx.appVolumes.lifecycle.applyTaskResults(node.id, input.appVolumeTaskResults);
			if (input.purgedAppVolumes?.length) this.ctx.appVolumes.lifecycle.applyPurged(node.id, input.purgedAppVolumes);
			if (input.storageBucketDeletions?.length)
				this.ctx.storage.applyBucketDeletions(node.id, input.storageBucketDeletions);
			if (input.storageBucketConfigs?.length)
				this.ctx.storage.applyBucketConfigReports(node.id, input.storageBucketConfigs);
			if (input.storageRootKeys?.length) this.ctx.storage.applyRootKeyReports(node.id, input.storageRootKeys);
			if (input.storageReplication?.length)
				this.ctx.storageReplication.applyReports(node.id, input.storageReplication);
			// Disks first (capacity, missing mounts, Yoal mounts turning ready), then share mounts, which
			// register a mounted share as a disk once the inventory shows it (docs/STORAGE.md §3).
			if (input.volumes) this.ctx.disks.applyInventory(node.id, input.volumes);
			this.ctx.disks.applyMountReport(node.id, input.diskMounts, input.unmountedDisks);
			this.ctx.shares.applyNodeReport(node.id, input.shareMounts, input.unmountedShares);
			if (input.volumeProfileResults?.length) this.ctx.disks.applyProfileResults(node.id, input.volumeProfileResults);
			// Disk pools (D268) after the inventory: a mounted pool registers as a disk once it shows there.
			if (input.poolStatus?.length) this.ctx.pools.applyStatus(node.id, input.poolStatus);
			if (input.poolBenchResults?.length) this.ctx.pools.applyBenchResults(node.id, input.poolBenchResults);
			this.ctx.nodeEnv.applyReport(node.id, input.nodeEnv);
			if (input.links?.length) this.ctx.links.applySamples(node.id, input.links);
			// Server resource history (D518): one minute and one hour bucket per beat.
			try {
				this.ctx.nodeResources.record(node.id, input.stats, now);
			} catch (error) {
				console.error('[heartbeat] resource history:', error);
			}
			if (input.linkTestResults?.length) this.ctx.links.applyTestResults(node.id, input.linkTestResults);
			// Custom domains go `active` once an edge reports serving their certificate.
			if (input.stats?.certs?.length) {
				try {
					this.ctx.domains.applyServedCertificates(input.stats.certs);
				} catch (cause) {
					console.error('[nodes] could not apply certificate report:', cause);
				}
			}
			// A database move waits for its source to stop the attached apps before dumping (D97).
			this.ctx.moves.onHeartbeat(node.id, input.actualStateVersion, workloadIds);
			this.ctx.relocations.onHeartbeat(node.id, input.actualStateVersion, workloadIds);
			// A replica promotion waits for the old primary's node to stop it (C7, §9.3).
			this.ctx.databaseReplicas.onHeartbeat(node.id, input.actualStateVersion, workloadIds);
			// A fleet rollout waiting on this node's update hears about it now rather than on its next
			// poll; last, so its checks see the workload statuses this heartbeat carried (CLUSTERING §3.11).
			if (Object.keys(settled).length > 0) this.ctx.nodeRollouts?.nodeSettled(node.id);
			// A node back from an offline drill closes it with the measured times (D235).
			this.ctx.nodeDrills?.onHeartbeat(node.id);
			return this.stateVersion();
		})();

		// Fire-and-forget async handlers run after the transaction commits so they observe committed rows.
		if (input.databaseReplicaPromotionResults?.length)
			void this.ctx.databaseReplicas
				.applyPromotionResults(node.id, input.databaseReplicaPromotionResults)
				.catch((error: unknown) =>
					this.ctx.databaseMembers.onPromotionResultFailure(input.databaseReplicaPromotionResults?.[0]?.failoverId, error),
				);
		// W11: fence-notice/failure/promotion events; audited and alerted.
		if (input.databaseMemberEvents?.length)
			void this.ctx.databaseMembers
				.applyMemberEvents(node.id, input.databaseMemberEvents)
				.catch((error: unknown) => console.error(`[database-members] member event: ${(error as Error).message}`));
		if (input.databaseSyncResults?.length)
			void this.ctx.databaseMembers
				.applySyncResults(node.id, input.databaseSyncResults)
				.catch((error: unknown) => console.error(`[database-members] sync result: ${(error as Error).message}`));
		if (input.databaseSwitchoverResults?.length)
			void this.ctx.databaseMembers
				.applySwitchoverResults(node.id, input.databaseSwitchoverResults)
				.catch((error: unknown) => console.error(`[database-members] switchover result: ${(error as Error).message}`));

		// The first heartbeat finishes the join that created this node (D315).
		if (node.lastHeartbeatAt === null) this.settleJoinActivity(node.id, node.name);
		return { ok: true, desiredStateVersion };
	}

	/** Mark the `node-join` activity for the token this node joined with as done. */
	private settleJoinActivity(nodeId: string, name: string): void {
		if (!this.ctx.inbox) return;
		const token = this.ctx.sqlite
			.query<{ id: string }, [string]>('SELECT id FROM node_join_tokens WHERE used_by_node_id = ?')
			.get(nodeId);
		if (!token) return;
		this.ctx.inbox.activities.update('node-join', token.id, {
			status: 'succeeded',
			message: `${name} joined and checked in.`,
			subject: { kind: 'node', id: nodeId, label: name },
		});
	}

	/** Fail `node-join` activities whose token expired unused (from the maintenance sweep). */
	private expireJoinActivities(now: number): void {
		const inbox = this.ctx.inbox;
		if (!inbox) return;
		for (const open of inbox.activities.openFor('node-join')) {
			const token = this.ctx.sqlite
				.query<{ expiresAt: number; usedAt: number | null }, [string]>(
					'SELECT expires_at AS expiresAt, used_at AS usedAt FROM node_join_tokens WHERE id = ?',
				)
				.get(open.sourceId);
			if (!token)
				inbox.activities.update('node-join', open.sourceId, { status: 'cancelled', message: 'The join command was withdrawn.' });
			else if (token.usedAt === null && token.expiresAt < now)
				inbox.activities.update('node-join', open.sourceId, {
					status: 'failed',
					error: 'The join command expired before a machine used it. Create a new one.',
				});
		}
	}

	/** Called by the maintenance sweep; returns nodes that just went offline. */
	markStale(): Array<{ nodeId: string; offlineForMs: number }> {
		const now = this.ctx.now();
		this.expireJoinActivities(now);
		this.expireMaintenance(now);
		const stale = this.ctx.db
			.select()
			.from(nodes)
			.where(and(eq(nodes.status, 'online'), sql`coalesce(${nodes.lastHeartbeatAt}, ${nodes.createdAt}) < ${now - OFFLINE_AFTER_MS}`))
			.all();
		for (const node of stale)
			this.ctx.db.update(nodes).set({ status: 'offline', updatedAt: now }).where(eq(nodes.id, node.id)).run();
		return stale.map((node) => ({ nodeId: node.id, offlineForMs: now - (node.lastHeartbeatAt ?? node.createdAt) }));
	}

	/**
	 * Every node that is currently unhealthy, for alerting (DESIGN §8: node offline > 2 min).
	 * `no_heartbeat` nodes carry how long they have been silent; `caddy_down` nodes still
	 * heartbeat but report that their proxy is not serving, so the caller tracks the duration.
	 */
	unhealthy(): UnhealthyNode[] {
		const now = this.ctx.now();
		return this.ctx.db
			.select()
			.from(nodes)
			.all()
			.flatMap((node): UnhealthyNode[] => {
				// Maintenance mode suppresses node alerts (D452): the operator said it may go quiet.
				if (maintenanceFor(node, now)) return [];
				const last = node.lastHeartbeatAt ?? node.createdAt;
				if (last < now - OFFLINE_AFTER_MS)
					return [{ nodeId: node.id, name: node.name, reason: 'no_heartbeat' as const, offlineForMs: now - last }];
				if (node.status === 'offline')
					return [{ nodeId: node.id, name: node.name, reason: 'caddy_down' as const, offlineForMs: null }];
				return [];
			});
	}

	setDraining(principal: Principal, nodeId: string, draining: boolean): NodeView {
		this.assertPlatformAdmin(principal, 'platform:drain');
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		this.ctx.db
			.update(nodes)
			.set({ status: draining ? 'draining' : 'online', updatedAt: this.ctx.now() })
			.where(eq(nodes.id, nodeId))
			.run();
		this.ctx.audit.record({
			principal,
			action: draining ? 'node.drain' : 'node.resume',
			resource: 'node',
			resourceId: nodeId,
			args: { name: node.name, from: node.status },
			result: 'ok',
		});
		this.bump();
		if (draining) this.ctx.nodeDrain.startActivity(principal, node);
		else this.ctx.nodeDrain.mirror();
		return this.view({ ...node, status: draining ? 'draining' : 'online' });
	}

	/** What is still on a node and what its drain is doing about each (D271). */
	drainReport(principal: Principal, nodeId: string): NodeDrainReport {
		this.assertPlatformAdmin(principal, 'platform:read');
		const node = this.ctx.db.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		return this.ctx.nodeDrain.report(nodeId);
	}

	/**
	 * Maintenance mode (D452): the node takes no new placements, its alerts are suppressed and
	 * rollout waves skip it, but nothing running on it moves (that is a drain). Ends by itself at
	 * `until`, or when someone ends it. Setting it again replaces the reason and end time.
	 */
	setMaintenance(principal: Principal, nodeId: string, input: NodeMaintenanceRequest): NodeView {
		this.assertPlatformAdmin(principal, 'platform:drain');
		const parsed = nodeMaintenanceRequestSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError(parsed.error.issues.map((issue) => issue.message).join('; '));
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		const now = this.ctx.now();
		const until = parsed.data.until ? Date.parse(parsed.data.until) : null;
		if (until !== null && until <= now) throw new ValidationError('The end time is in the past.');
		const changes = {
			maintenanceReason: parsed.data.reason,
			maintenanceSince: maintenanceFor(node, now) ? node.maintenanceSince : now,
			maintenanceUntil: until,
			maintenanceBy: principal.userId ?? null,
			updatedAt: now,
		};
		this.ctx.db.update(nodes).set(changes).where(eq(nodes.id, nodeId)).run();
		this.ctx.audit.record({
			principal,
			action: 'node.maintenance',
			resource: 'node',
			resourceId: nodeId,
			args: { name: node.name, reason: parsed.data.reason, until: parsed.data.until ?? null, draining: node.status === 'draining' },
			result: 'ok',
		});
		return this.view({ ...node, ...changes });
	}

	/** End maintenance mode (D452); a no-op when it is already off. */
	clearMaintenance(principal: Principal, nodeId: string): NodeView {
		this.assertPlatformAdmin(principal, 'platform:drain');
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		if (node.maintenanceSince === null) return this.view(node);
		const now = this.ctx.now();
		const changes = { maintenanceReason: null, maintenanceSince: null, maintenanceUntil: null, maintenanceBy: null, updatedAt: now };
		this.ctx.db.update(nodes).set(changes).where(eq(nodes.id, nodeId)).run();
		this.ctx.audit.record({
			principal,
			action: 'node.maintenance_end',
			resource: 'node',
			resourceId: nodeId,
			args: { name: node.name, reason: node.maintenanceReason, since: node.maintenanceSince ? new Date(node.maintenanceSince).toISOString() : null },
			result: 'ok',
		});
		return this.view({ ...node, ...changes });
	}

	/** Maintenance whose end time passed is cleared and audited (from the maintenance sweep). */
	private expireMaintenance(now: number): void {
		const expired = this.ctx.db
			.select({ id: nodes.id, name: nodes.name, reason: nodes.maintenanceReason })
			.from(nodes)
			.where(sql`${nodes.maintenanceUntil} IS NOT NULL AND ${nodes.maintenanceUntil} <= ${now}`)
			.all();
		for (const node of expired) {
			this.ctx.db
				.update(nodes)
				.set({ maintenanceReason: null, maintenanceSince: null, maintenanceUntil: null, maintenanceBy: null, updatedAt: now })
				.where(eq(nodes.id, node.id))
				.run();
			this.ctx.audit.record({
				action: 'node.maintenance_end',
				resource: 'node',
				resourceId: node.id,
				args: { name: node.name, reason: node.reason, expired: true },
				result: 'ok',
			});
		}
	}

	/** Mark a node as a git Builder (D3). Only a platform admin may change fleet-wide roles. */
	setBuilder(principal: Principal, nodeId: string, builder: boolean): NodeView {
		this.assertPlatformAdmin(principal);
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		this.ctx.db
			.update(nodes)
			.set({ canBuild: builder, updatedAt: this.ctx.now() })
			.where(eq(nodes.id, nodeId))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'node.set_builder',
			resource: 'node',
			resourceId: nodeId,
			args: { builder },
			result: 'ok',
		});
		return this.view({ ...node, canBuild: builder });
	}

	/**
	 * Hand the edge role to another node (D98). The roles swap: the target terminates ingress and
	 * serves every static site, the old edge becomes a worker that keeps what was admitted to it.
	 * Everything follows from desired state, so both agents converge on their next pull. Outside
	 * Yoal the operator still points DNS at the new edge and gives it TLS settings; that is why the
	 * dashboard asks for a typed confirmation.
	 */
	setEdge(principal: Principal, nodeId: string): NodeView {
		this.assertPlatformAdmin(principal);
		if (this.ctx.config.edgeNodeId)
			throw new ConflictError(
				'The edge is pinned to a node in System → Environment → Values → Platform (YOAL_EDGE_NODE_ID). Clear it there first.',
			);
		const target = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!target) throw new NotFoundError('Node');
		if (target.mode === 'edge') throw new ConflictError(`"${target.name}" is already the edge node.`);
		if (target.status !== 'online')
			throw new ConflictError(`"${target.name}" is ${target.status}; only an online node can take over ingress.`);
		const previous = this.ctx.db.select().from(nodes).where(eq(nodes.mode, 'edge')).get();
		// The new edge proxies to whatever stays on the old one, so it needs an address to reach it.
		if (previous && !previous.publicAddress) {
			const blockers = this.removalBlockers(previous.id);
			if (blockers.length)
				throw new ConflictError(
					`"${previous.name}" still hosts ${blockers.join('; ')}, and has no address the new edge could proxy to. Give it one (Edit node) or move them first.`,
				);
		}

		const now = this.ctx.now();
		this.ctx.db.transaction(() => {
			if (previous)
				this.ctx.db.update(nodes).set({ mode: 'worker', updatedAt: now }).where(eq(nodes.id, previous.id)).run();
			this.ctx.db.update(nodes).set({ mode: 'edge', updatedAt: now }).where(eq(nodes.id, nodeId)).run();
		});
		this.ctx.audit.record({
			principal,
			action: 'node.set_edge',
			resource: 'node',
			resourceId: nodeId,
			args: { name: target.name, previous: previous ? { id: previous.id, name: previous.name } : null },
			result: 'ok',
		});
		this.bump();
		// The old edge leaves the ingress set, and its copy of the wildcard key must be replaced.
		if (previous) this.ctx.certificates.onIngressRemoved(previous.id);
		return this.view({ ...target, mode: 'edge', updatedAt: now });
	}

	/**
	 * Edit operator settings: name, the address the edge proxies to, the workload-slice budget and
	 * the Builder role. The slice budget cannot drop below what admitted workloads already reserve
	 * (D42), because the kernel limit would then OOM-kill workloads the control plane accepted.
	 * Every change is in desired state, so agents converge on their next pull.
	 */
	/**
	 * Move a node that joined with host-provided networking onto the managed overlay (C1): give it
	 * an overlay address and record the underlay endpoint other nodes dial. Its helper creates the
	 * key pair when it first applies the overlay, and the heartbeat stores the public key.
	 * Workloads keep running; upstreams move to the overlay address once the key arrives.
	 */
	adoptOverlay(principal: Principal, nodeId: string, input: { endpoint?: string | null }): NodeView {
		this.assertPlatformAdmin(principal);
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		if (node.networkMode !== 'external') throw new ConflictError(`"${node.name}" is already on the managed overlay.`);
		const { cidr, listenPort } = this.ctx.cluster.get().overlay;
		const endpoint = input.endpoint?.trim() ? withPort(input.endpoint.trim(), listenPort) : null;
		if (endpoint && !/^[A-Za-z0-9.\-[\]:]+$/.test(endpoint))
			throw new ValidationError('The endpoint is host or host:port, without a scheme or path.');
		const used = new Set(
			this.ctx.sqlite
				.query<{ address: string }, []>('SELECT private_address AS address FROM nodes WHERE private_address IS NOT NULL')
				.all()
				.map((row) => row.address),
		);
		const privateAddress = allocateOverlayAddress(cidr, used);
		if (!privateAddress) throw new ConflictError('The overlay CIDR has no free address. Widen it before adding another node.');
		const now = this.ctx.now();
		const changes = {
			networkMode: 'yoal' as const,
			privateAddress,
			privateCidr: cidr,
			wgEndpoint: endpoint,
			wgListenPort: listenPort,
			wgPublicKey: null,
			// The edge keeps serving its own routes on loopback; a worker is proxied on the overlay.
			...(node.mode === 'edge' ? {} : { publicAddress: `${privateAddress}:8080` }),
			updatedAt: now,
		};
		this.ctx.db.update(nodes).set(changes).where(eq(nodes.id, nodeId)).run();
		this.ctx.audit.record({
			principal,
			action: 'node.overlay_adopt',
			resource: 'node',
			resourceId: nodeId,
			args: { privateAddress, endpoint },
			result: 'ok',
		});
		this.bump();
		return this.view({ ...node, ...changes });
	}

	update(principal: Principal, nodeId: string, input: NodeUpdate, options: { force?: boolean } = {}): NodeView {
		this.assertPlatformAdmin(principal);
		const reservedLabel = Object.keys(input.labels ?? {}).find((key) => key.startsWith('yoal.io/'));
		if (reservedLabel)
			throw new ValidationError(
				`Label "${reservedLabel}" uses yoal.io/, which is reserved for derived hardware facts.`,
			);
		const parsed = nodeUpdateSchema.safeParse(input);
		if (!parsed.success)
			throw new ValidationError(parsed.error.issues.map((issue) => issue.message).join('; '));
		const patch = parsed.data;
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');

		if (patch.sliceMemoryMb !== undefined && patch.sliceMemoryMb < node.sliceMemoryMb) {
			const reserved =
				this.ctx.workloads.capacityInternal().find((item) => item.nodeId === nodeId)?.reservedMemoryMb ?? 0;
			if (patch.sliceMemoryMb < reserved)
				throw new ValidationError(
					`Workloads on ${node.name} already reserve ${reserved} MB; the slice budget cannot be lower than that. Move or shrink workloads first.`,
				);
		}

		const changes: Partial<typeof nodesTable.$inferInsert> = {};
		let removedRoles: NodeRole[] = [];
		if (patch.name !== undefined && patch.name !== node.name) changes.name = patch.name;
		if (patch.publicAddress !== undefined) {
			const address = patch.publicAddress || null;
			if (address !== node.publicAddress) changes.publicAddress = address;
		}
		if (patch.sliceMemoryMb !== undefined && patch.sliceMemoryMb !== node.sliceMemoryMb)
			changes.sliceMemoryMb = patch.sliceMemoryMb;
		if (patch.sliceCpuWeight !== undefined && patch.sliceCpuWeight !== node.sliceCpuWeight)
			changes.sliceCpuWeight = patch.sliceCpuWeight;
		if (patch.canBuild !== undefined && patch.canBuild !== node.canBuild) changes.canBuild = patch.canBuild;
		if (patch.zone !== undefined && patch.zone !== node.zone) changes.zone = patch.zone;
		// HA-PLAN H26: a region needs REGIONS, and a zone belongs to exactly one region.
		assertRegionWrites(this.ctx.config, [{ field: 'node.region', value: patch.region, current: node.region }]);
		if (patch.region !== undefined && regionOf({ region: patch.region }) !== regionOf(node)) changes.region = regionOf({ region: patch.region });
		if (changes.zone !== undefined || changes.region !== undefined) {
			const issue = zoneRegionIssue(
				this.ctx.db.select({ id: nodes.id, name: nodes.name, zone: nodes.zone, region: nodes.region }).from(nodes).all(),
				{ nodeId: node.id, zone: changes.zone, region: changes.region },
			);
			if (issue) throw new ValidationError(issue);
		}
		// W13 review: a node's region is what keeps `sync`, automatic promotion and `spread: region`
		// inside a region, so it does not change under a database member, a region-spread copy or an
		// open region promotion, unless a platform admin forces it (audited, with what it affects).
		let regionAffected: string[] = [];
		if (changes.region !== undefined) {
			regionAffected = this.regionChangeBlockers(node.id);
			// Returning to `default` is always allowed (the documented way back, Wave 5 decision);
			// it is audited with what it affects, like a forced change.
			if (regionAffected.length > 0 && changes.region !== DEFAULT_REGION) {
				if (!options.force)
					throw new ConflictError(
						`${node.name} cannot move to region "${changes.region}": ${regionAffected.join('; ')}. Move those first, or force it as a platform admin if you accept the effect on each.`,
					);
				if (!this.ctx.platformIam.canAdminister(principal))
					throw new CoreError('forbidden', 'Forcing a region change needs a platform admin.', 403);
			}
		}
		if (patch.roles !== undefined) {
			const next = [...new Set(patch.roles)] as NodeRole[];
			const removed = rolesFor(node).filter((role) => !next.includes(role));
			if (removed.length) this.assertRolesRemovable(node, removed);
			removedRoles = removed;
			if (JSON.stringify(next) !== node.rolesJson) changes.rolesJson = JSON.stringify(next);
		}
		if (patch.labels !== undefined) {
			const next = patch.labels;
			if (JSON.stringify(next) !== JSON.stringify(labelsFor(node.labelsJson)))
				changes.labelsJson = JSON.stringify(next);
		}
		if (patch.taints !== undefined) {
			const next = mergeTaints([], patch.taints);
			if (JSON.stringify(next) !== JSON.stringify(taintsFor(node.taintsJson)))
				changes.taintsJson = next.length > 0 ? JSON.stringify(next) : null;
		}
		if (patch.lanEndpoint !== undefined) {
			const next = patch.lanEndpoint || null;
			if (next !== node.lanEndpoint) changes.lanEndpoint = next;
		}
		if (patch.privateNetwork !== undefined) {
			const next = patch.privateNetwork || null;
			if (next !== node.privateNetwork) changes.privateNetwork = next;
		}
		if (patch.cpuBudgetMillis !== undefined) {
			const next = patch.cpuBudgetMillis ?? null;
			if (next !== node.cpuBudgetMillis) changes.cpuBudgetMillis = next;
		}
		const dataDir = patch.dataDir === undefined ? node.storageDataDir : patch.dataDir || null;
		const buildDir = patch.buildDir === undefined ? node.storageBuildDir : patch.buildDir || null;
		if (dataDir && buildDir && (dataDir === buildDir || dataDir.startsWith(`${buildDir}/`) || buildDir.startsWith(`${dataDir}/`)))
			throw new ValidationError('The data and build directories must be separate; neither may contain the other.');
		if (dataDir !== node.storageDataDir) changes.storageDataDir = dataDir;
		if (buildDir !== node.storageBuildDir) changes.storageBuildDir = buildDir;
		if (Object.keys(changes).length === 0) return this.view(node);

		const now = this.ctx.now();
		this.ctx.db
			.update(nodes)
			.set({ ...changes, updatedAt: now })
			.where(eq(nodes.id, nodeId))
			.run();
		this.ctx.audit.record({
			principal,
			action: 'node.update',
			resource: 'node',
			resourceId: nodeId,
			args: regionAffected.length > 0 ? { ...changes, force: options.force === true, affected: regionAffected } : changes,
			result: 'ok',
		});
		// Address, slice and storage changes all reach agents through desired state. A region change
		// re-renders every node's member policy too (`membersDesired` is per node, H26).
		this.bump();
		// Removing the ingress role takes the key away with the payload, but not from the machine:
		// every ACME certificate is reissued (HA-PLAN H20, CLUSTERING §7.3 "Key security").
		if (removedRoles.includes('ingress')) this.ctx.certificates.onIngressRemoved(nodeId);
		const view = this.view({ ...node, ...changes, updatedAt: now });
		return regionAffected.length > 0 ? { ...view, warnings: regionAffected.map((item) => `Moved while ${item.startsWith('a region') ? item : `it ${item}`}.`) } : view;
	}

	/**
	 * Why this node's region must not change now (HA-PLAN H26): the database members it holds, the
	 * `spread: region` copies on it, and an open region promotion. Empty when it may.
	 */
	regionChangeBlockers(nodeId: string): string[] {
		const out: string[] = [];
		const open = this.ctx.sqlite.query<{ to_region: string }, []>('SELECT to_region FROM region_promotions WHERE finished_at IS NULL LIMIT 1').get();
		if (open) out.push(`a region promotion to ${open.to_region} is open`);
		const members = this.ctx.sqlite
			.query<{ name: string }, [string, string]>(
				`SELECT name FROM databases WHERE deleted_at IS NULL AND (node_id = ?
				   OR id IN (SELECT database_id FROM database_replicas WHERE node_id = ? AND removing_at IS NULL)) ORDER BY name`,
			)
			.all(nodeId, nodeId)
			.map((row) => row.name);
		if (members.length) out.push(`holds database members (${members.join(', ')})`);
		const clusterSpread = this.ctx.cluster.get().replicas.spread;
		const spread = this.ctx.sqlite
			.query<{ slug: string; spec: string; placement: string | null }, [string, string]>(
				`SELECT DISTINCT p.slug AS slug, w.spec_json AS spec, p.placement_json AS placement FROM workloads w
				   JOIN projects p ON p.id = w.project_id AND p.deleted_at IS NULL
				  WHERE w.node_id = ? OR EXISTS (SELECT 1 FROM workload_replicas r WHERE r.workload_id = w.id AND r.node_id = ?)`,
			)
			.all(nodeId, nodeId)
			.filter(
				(row) =>
					resolvedSpread(
						parseJson<{ placement?: { spread?: ReplicaSpread } } | null>(row.spec, null)?.placement,
						parseJson<{ spread?: ReplicaSpread } | null>(row.placement, null),
						clusterSpread,
					) === 'region',
			)
			.map((row) => row.slug);
		if (spread.length) out.push(`holds spread: region copies (${[...new Set(spread)].sort().join(', ')})`);
		return out;
	}

	/** Refuse dropping a role while resources placed under it still run on the node. */
	private assertRolesRemovable(node: typeof nodesTable.$inferSelect, removed: NodeRole[]): void {
		const blockers: string[] = [];
		if ((removed.includes('ingress') || removed.includes('control')) && node.mode === 'edge')
			blockers.push('it is the edge and terminates ingress');
		if (removed.includes('compute')) {
			const running = this.ctx.db
				.select({ id: workloads.id })
				.from(workloads)
				.where(eq(workloads.nodeId, node.id))
				.all();
			if (running.length) blockers.push(`${running.length} app workload(s)`);
		}
		if (removed.includes('data')) {
			const dbs = this.ctx.db
				.select({ id: databases.id })
				.from(databases)
				.where(and(eq(databases.nodeId, node.id), isNull(databases.deletedAt)))
				.all();
			const stores = this.ctx.db
				.select({ id: storageInstances.id })
				.from(storageInstances)
				.where(and(eq(storageInstances.nodeId, node.id), isNull(storageInstances.deletedAt)))
				.all();
			if (dbs.length) blockers.push(`${dbs.length} database(s)`);
			if (stores.length) blockers.push(`${stores.length} storage instance(s)`);
		}
		if (blockers.length)
			throw new ConflictError(
				`"${node.name}" still runs ${blockers.join(' and ')}. Move or delete them before removing a role.`,
			);
	}

	/**
	 * Storage paths for the node's root `yoal-storage.service`. It asks the control plane rather
	 * than trusting the request file the agent drops, so only a platform admin picks paths (D48).
	 */
	storageFor(token: string): NodeStorage {
		return this.effectiveStorage(this.authenticate(token));
	}

	/**
	 * D48 directories the node should use: its explicit setting, else the most-free local ready disk
	 * of the `site-data` / `builds` default tier on this node (docs/STORAGE.md §2.2), else the
	 * install default.
	 */
	effectiveStorage(node: { id: string; storageDataDir: string | null; storageBuildDir: string | null }): NodeStorage {
		return {
			dataDir: node.storageDataDir ?? this.ctx.disks.nodeDirectory('site-data', node.id),
			buildDir: node.storageBuildDir ?? this.ctx.disks.nodeDirectory('builds', node.id),
		};
	}

	rotateToken(principal: Principal, nodeId: string): { token: string } {
		this.assertPlatformAdmin(principal);
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		const token = randomToken(32);
		this.ctx.db.update(nodes).set({ tokenHash: sha256Hex(token), updatedAt: this.ctx.now() }).where(eq(nodes.id, nodeId)).run();
		this.ctx.audit.record({ principal, action: 'node.rotate_token', resource: 'node', resourceId: nodeId, result: 'ok' });
		return { token };
	}

	/**
	 * What still lives on a node and so blocks removing it. Removal never moves or deletes data:
	 * the operator relocates or deletes these first, exactly as removing a disk works (D169).
	 * Soft-deleted rows do not count; their purge simply never runs once the node is gone.
	 */
	removalBlockers(nodeId: string): string[] {
		const names = (rows: Array<{ name: string }>) => rows.map((row) => `"${row.name}"`);
		const blockers: string[] = [];
		const placed = this.ctx.db
			.select({ name: projects.name })
			.from(projects)
			.where(and(eq(projects.placement, nodeId), isNull(projects.deletedAt)))
			.all();
		if (placed.length) blockers.push(`projects placed on it (${names(placed).join(', ')})`);
		const running = this.ctx.db
			.select({ name: projects.name })
			.from(workloads)
			.innerJoin(projects, eq(projects.id, workloads.projectId))
			.where(and(eq(workloads.nodeId, nodeId), isNull(projects.deletedAt)))
			.all();
		if (running.length) blockers.push(`app workloads (${names(running).join(', ')})`);
		const dbs = this.ctx.db
			.select({ name: databases.name })
			.from(databases)
			.where(and(eq(databases.nodeId, nodeId), isNull(databases.deletedAt)))
			.all();
		if (dbs.length) blockers.push(`databases (${names(dbs).join(', ')})`);
		const stores = this.ctx.db
			.select({ name: storageInstances.name })
			.from(storageInstances)
			.where(and(eq(storageInstances.nodeId, nodeId), isNull(storageInstances.deletedAt)))
			.all();
		if (stores.length) blockers.push(`storage instances (${names(stores).join(', ')})`);
		const volumes = this.ctx.db
			.select({ name: appVolumes.name })
			.from(appVolumes)
			.where(and(eq(appVolumes.nodeId, nodeId), isNull(appVolumes.deletedAt)))
			.all();
		if (volumes.length) blockers.push(`app volumes (${names(volumes).join(', ')})`);
		const moving = this.ctx.moves.nodeBlockers(nodeId);
		if (moving.length) blockers.push(`database moves in progress (${moving.join(', ')})`);
		// A live read replica must be removed first; one already being removed is forgotten (C7).
		const replicaCount = this.ctx.databaseReplicas.liveCountOnNode(nodeId);
		if (replicaCount) blockers.push(`database replicas (${replicaCount}; remove them first)`);
		return blockers;
	}

	/**
	 * Forget a worker node: its token stops working at once, its disk registrations and studio
	 * sessions go, and builds it had claimed return to the queue. History (deployments, builds,
	 * logs, audit) keeps the node id. The edge cannot be removed — it terminates ingress — and a
	 * node that still hosts anything is refused with the list of what to move first. Nothing on
	 * the machine itself changes; the operator uninstalls the agent there.
	 */
	remove(principal: Principal, nodeId: string): { ok: true; requeuedBuilds: number } {
		this.assertPlatformAdmin(principal);
		const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
		if (!node) throw new NotFoundError('Node');
		if (this.ctx.ingressSet.isIngress(nodeId))
			throw new ConflictError(
				`"${node.name}" is an ingress node (an edge node). It terminates ingress for every site, so it cannot be removed.`,
			);
		const blockers = this.removalBlockers(nodeId);
		if (blockers.length)
			throw new ConflictError(
				`"${node.name}" still hosts ${blockers.join('; ')}. Move or delete them first.`,
			);

		// Before the row goes: if it terminated ingress, certificates it held are reissued. The call
		// is a no-op while `SHARED_CERTIFICATES` is off or no certificate exists.
		const allNodes = this.ctx.db.select({ id: nodes.id, mode: nodes.mode, rolesJson: nodes.rolesJson }).from(nodes).all();
		const terminatedIngress =
			isIngressNode(nodeId, ingressNodeIds(allNodes, this.ctx.config.edgeNodeId ?? null)) ||
			nodeRoles(node).includes('ingress');
		if (terminatedIngress) this.ctx.certificates.onIngressRemoved(nodeId);
		let requeuedBuilds = 0;
		this.ctx.db.transaction(() => {
			requeuedBuilds = this.ctx.builds.releaseNodeClaims(nodeId);
			this.ctx.pipelines.engine.releaseNode(nodeId);
			this.ctx.db.delete(databaseStudioSessions).where(eq(databaseStudioSessions.nodeId, nodeId)).run();
			this.ctx.disks.forgetNode(nodeId);
			// Share mounts on it are forgotten with it; the share definitions stay.
			this.ctx.db.delete(shareMounts).where(eq(shareMounts.nodeId, nodeId)).run();
			// Its certificates stay trusted by every peer until revoked; do it with the removal.
			this.ctx.nodeCa.revoke(nodeId, 'node removed');
			this.ctx.db.delete(serviceEndpoints).where(eq(serviceEndpoints.consumerNodeId, nodeId)).run();
			this.ctx.db.delete(serviceEndpoints).where(eq(serviceEndpoints.upstreamNodeId, nodeId)).run();
			this.ctx.nodeResources.forgetNode(nodeId);
			this.ctx.db.delete(nodes).where(eq(nodes.id, nodeId)).run();
			// A removed node can never confirm a purge an earlier move left for it.
			this.ctx.moves.forgetNode(nodeId);
			this.ctx.databaseReplicas.forgetNode(nodeId);
		});
		this.ctx.ai.rehomeServers();
		this.ctx.audit.record({
			principal,
			action: 'node.remove',
			resource: 'node',
			resourceId: nodeId,
			args: { name: node.name, mode: node.mode, publicAddress: node.publicAddress, requeuedBuilds },
			result: 'ok',
		});
		// The edge drops any proxy routes that pointed at this node on its next pull.
		this.bump();
		return { ok: true, requeuedBuilds };
	}

	stateVersion(): number {
		return this.ctx.projects.stateVersion();
	}

	waitForStateChange(sinceVersion: number, timeoutMs: number, signal?: AbortSignal): Promise<number> {
		return this.ctx.projects.waitForBump(sinceVersion, timeoutMs, signal);
	}

	bump(): void {
		this.ctx.projects.bump();
	}

	/** Provider-side overlay listeners for services this node hosts (C2, C7); see `desired-state/endpoints.ts`. */
	serviceProvidersForNode(nodeId: string): ServiceProvider[] {
		return new EndpointState(this.ctx).serviceProvidersForNode(nodeId);
	}

	/** Upsert the public node certificate; the private key never reaches this process. */
	private storeCertificate(nodeId: string, certificate: NodeIdentityCertificate | undefined, now: number): void {
		if (!certificate) return;
		const expiresAt = Date.parse(certificate.expiresAt);
		if (!Number.isFinite(expiresAt)) return;
		const existing = this.ctx.db
			.select({ nodeId: nodeCertificates.nodeId })
			.from(nodeCertificates)
			.where(eq(nodeCertificates.nodeId, nodeId))
			.get();
		if (existing) {
			this.ctx.db
				.update(nodeCertificates)
				.set({
					serial: certificate.fingerprint,
					certPem: certificate.certPem,
					issuedAt: now,
					expiresAt,
					revokedAt: null,
				})
				.where(eq(nodeCertificates.nodeId, nodeId))
				.run();
		} else {
			this.ctx.db
				.insert(nodeCertificates)
				.values({
					nodeId,
					serial: certificate.fingerprint,
					certPem: certificate.certPem,
					caSerial: null,
					issuedAt: now,
					expiresAt,
					revokedAt: null,
				})
				.run();
		}
	}

	/**
	 * Everything the pure peer graph needs: the nodes, the CIDR and the options, with mesh mode's
	 * pair states and names when it is on (§4.7). One source, so desired state, joins and the Fleet
	 * map's path labels always agree.
	 */
	overlayGraph(): { nodes: OverlayNode[]; cidr: string; options: OverlayGraphOptions } {
		const cfg = this.ctx.cluster.get().overlay;
		const base = this.overlayNodes();
		if (cfg.mode !== 'mesh') return { nodes: base, cidr: cfg.cidr, options: { ...cfg, mode: 'hub' } };
		const observed = observedEndpoints(base, this.ctx.overlayMesh.reports(), this.ctx.now());
		const withObserved = base.map((node) => ({ ...node, observedEndpoint: observed.get(node.id) ?? null }));
		return {
			nodes: withObserved,
			cidr: cfg.cidr,
			options: { ...cfg, mode: 'mesh', meshPairs: this.ctx.overlayMesh.states(), hosts: overlayHosts(withObserved) },
		};
	}

	/**
	 * Full rows as the pure peer-graph builder needs them; mesh mode adds each node's observed
	 * endpoint on top (`overlayGraph`).
	 */
	overlayNodes(): OverlayNode[] {
		// Only the columns the peer graph reads: the JSON blobs (stats, hardware, status) stay unread.
		return this.ctx.db
			.select({
				id: nodesTable.id,
				name: nodesTable.name,
				mode: nodesTable.mode,
				canBuild: nodesTable.canBuild,
				rolesJson: nodesTable.rolesJson,
				zone: nodesTable.zone,
				networkMode: nodesTable.networkMode,
				privateAddress: nodesTable.privateAddress,
				wgPublicKey: nodesTable.wgPublicKey,
				publicAddress: nodesTable.publicAddress,
				wgEndpoint: nodesTable.wgEndpoint,
				lanEndpoint: nodesTable.lanEndpoint,
				privateNetwork: nodesTable.privateNetwork,
				capabilitiesJson: nodesTable.capabilitiesJson,
				createdAt: nodesTable.createdAt,
			})
			.from(nodesTable)
			.all()
			.map((row) => {
				// Parsed once per row: the three capability answers below read the same list.
				const caps = capabilities(row.capabilitiesJson);
				return {
					id: row.id,
					name: row.name,
					zone: row.zone,
					roles: rolesFor(row),
					networkMode: row.networkMode,
					privateAddress: row.privateAddress,
					wgPublicKey: row.wgPublicKey,
					publicAddress: row.publicAddress,
					wgEndpoint: row.wgEndpoint,
					lanEndpoint: row.lanEndpoint,
					privateNetwork: row.privateNetwork,
					// Only nodes with the Kubernetes component carry a machine subnet (docs/KUBERNETES.md §10).
					machineSubnet: caps.includes(KUBERNETES_CAPABILITY) ? machineSubnetFor(row.privateAddress) : null,
					acceptsSubnets: caps.includes(WG_SUBNETS_CAPABILITY),
					meshCapable: caps.includes(WG_MESH_CAPABILITY),
					joinedAt: row.createdAt,
				};
			});
	}

	/**
	 * The node that runs the identity process (IAM.md §11.2): the pinned one, else the edge, else the
	 * first online capable node. Shared by `desiredState` and `identityFor`, so they always agree.
	 */
	private identityNodeIdOf(
		fleet: ReadonlyArray<Pick<FleetNode, 'id' | 'status' | 'capabilitiesJson'>>,
		ingressId: string | null,
	): string | null {
		const identityCapable = fleet.filter((row) => capabilities(row.capabilitiesJson).includes(IDENTITY_CAPABILITY));
		const identityOnline = identityCapable.filter((row) => row.status === 'online');
		const configuredIdentityNode = this.ctx.sqlite
			.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?')
			.get(IDENTITY_NODE_SETTING)?.value ?? null;
		return selectIdentityNode(
			(identityOnline.length > 0 ? identityOnline : identityCapable).map((row) => row.id),
			configuredIdentityNode,
			ingressId,
		);
	}

	/**
	 * The identity projection the node behind `token` should hold: `desiredState(token).identity`,
	 * read without composing the rest of the node's desired state (O008).
	 */
	identityFor(token: string): ReturnType<typeof identityDesiredForNode> {
		const node = this.authenticate(token);
		const fleet = this.ctx.db
			.select({ id: nodes.id, mode: nodes.mode, status: nodes.status, capabilitiesJson: nodes.capabilitiesJson })
			.from(nodes)
			.all();
		const ingressId = firstIngress(fleet, this.ctx.config.edgeNodeId ?? null);
		return this.identityNodeIdOf(fleet, ingressId) === node.id ? identityDesiredForNode(this.ctx, node.id) : null;
	}

	/**
	 * Everything this node must converge to: releases, production and preview routes, redirects,
	 * revocations. Built fresh on every pull and cached by the agent.
	 *
	 * Each concern is built by its own part in `./desired-state/` (routes and site config, releases
	 * and workloads, endpoints, databases, ingress) over one shared `DesiredStateContext`. This
	 * composes them, in the order the fields have always been built and emitted, and
	 * `desired-state/golden.test.ts` pins the result.
	 */
	async desiredState(token: string): Promise<DesiredState> {
		const node = this.authenticate(token);
		const state = new DesiredStateContext(this.ctx, node);
		const { now, allNodes, ingressId, isIngress } = state;
		const routeState = new RouteState(state);
		const ingress = new IngressState(state);
		const control = new ControlState(state);
		const releaseState = new ReleaseState(state);
		const endpoints = new EndpointState(this.ctx, state.allNodes);

		const deploymentRoutes = routeState.deploymentRoutes();
		const { routes } = deploymentRoutes;
		const environmentRoutes = new EnvironmentRouteState(state).environmentRoutes(deploymentRoutes);
		const placeholders = ingress.placeholders(deploymentRoutes, environmentRoutes);
		// A node leased a release command needs that release (process apps) before it can run it.
		const releasePhase = nodeHasCapability(node, RELEASE_PHASE_CAPABILITY);
		if (releasePhase)
			for (const sha of this.ctx.releaseCommands.releaseShasForNode(node.id)) deploymentRoutes.releaseShas.add(sha);
		const [releaseSpecs, controlDesired, appVolumesDesired, databaseTasks, kubernetesBackupTasks] = await Promise.all([
			releaseState.releaseSpecs(deploymentRoutes.releaseShas),
			control.desired(),
			releaseState.appVolumes(),
			new DatabaseState(state, endpoints).tasks(),
			this.ctx.kubernetes.backupTasksForNode(node.id),
		]);
		const hostRedirects = routeState.hostRedirects();
		const workloadRows = releaseState.workloads();
		// Custom domains always clone the production route (stream B), so only projects with a
		// production pointer are candidates; staging-only projects must not serve them.
		const servedProjectIds = environmentRoutes.productionProjectIds;
		const databaseGateway = ingress.databaseGateway();
		const ingressPayload = ingress.ingress();

		// The separate user-pool identity process (IAM.md §11.2): one node per install. An operator
		// pins it with the `identity.node_id` setting; otherwise the edge or the first online capable
		// node wins. Scale-out later places pools individually; this scaffold sends every enabled
		// pool to that one node.
		const identityNodeId = this.identityNodeIdOf(allNodes, ingressId);

		// Every HA Wave 1 field passes the capability gate last (HA-PLAN §9 "Mixed versions").
		const offlineDrill = nodeHasCapability(node, OFFLINE_DRILL_CAPABILITY) ? (this.ctx.nodeDrills?.desiredForNode(node.id) ?? null) : null;
		const controlRollback: ControlRollbackTask | null = this.ctx.platformRollbacks?.taskFor(node) ?? null;
		return gateDesiredState({
			version: this.stateVersion(),
			nodeId: node.id,
			agentVersion: this.ctx.config.desiredAgentVersion ?? '0.1.0',
			nodeUpdate: this.updateTaskFor(node),
			// Only on the control node while a platform rollback waits for it (D450).
			...(controlRollback ? { controlRollback } : {}),
			// Only while a drill runs on this node, so every other payload stays byte-identical (D235).
			...(offlineDrill ? { offlineDrill } : {}),
			generatedAt: new Date(now).toISOString(),
			contentDomain: this.ctx.config.contentDomain,
			platformOrigin: this.ctx.config.platformOrigin,
			sliceMemoryMb: node.sliceMemoryMb,
			sliceCpuWeight: node.sliceCpuWeight,
			storage: this.effectiveStorage(node),
			releases: releaseSpecs,
			routes,
			// Kept until every session a revocation affects has expired (share sessions last up to
			// 30 days), not for a fixed window.
			revocations: this.ctx.access.revocations(),
			hostRedirects,
			placeholders,
			workloads: workloadRows,
			...releaseState.volumes(),
			// Disk pools (D268): only while DISK_POOLS is on and the agent has `disk-pools`, so every
			// other payload stays byte-identical; absent tells the agent to leave pools alone.
			...(() => {
				const pools = this.ctx.pools.desiredForNode(node);
				if (pools === undefined) return {};
				const poolBenchTasks = this.ctx.pools.benchTasksForNode(node.id);
				return poolBenchTasks.length > 0 ? { pools, poolBenchTasks } : { pools };
			})(),
			// agent.env settings (node-settings.ts): only to an agent with `node-env`, once anything is set.
			...(() => {
				const nodeEnv = this.ctx.nodeEnv.desiredFor(node);
				return nodeEnv ? { nodeEnv } : {};
			})(),
			linkProbes: this.ctx.links.probesForNode(node.id),
			linkTests: this.ctx.links.testsForNode(node.id),
			...appVolumesDesired,
			...databaseTasks,
			storageGateway: this.ctx.storage.gatewayForNode(node.id, isIngress, state.proxyAddress),
			studio: this.ctx.databaseStudio.desiredForNode(node.id),
			databaseGateway,
			containerConsole: this.ctx.containerConsole.desiredForNode(node),
			storageRoutes: [
				...this.ctx.storage.routesForNode(node.id, isIngress, state.proxyAddress),
				// The registry host streams like public S3: no body limit, no buffering (G1).
				...this.ctx.registry.routesForNode(node.id, isIngress, state.proxyAddress),
			],
			// Direct uploads (D521): only on an ingress with `direct-uploads`, only while the service is on.
			...(() => {
				const uploadHost =
					isIngress && nodeHasCapability(node, DIRECT_UPLOADS_CAPABILITY) ? this.ctx.directUploads.desiredUploadHost() : null;
				return uploadHost ? { uploadHost } : {};
			})(),
			// The registry's pull-through cache (G4): Podman mirrors docker.io/ghcr.io/quay.io through it.
			registryMirror: this.ctx.registry.mirrorForNodes(),
			storagePurges: this.ctx.storage.purgesForNode(node.id),
			brokerPurges: this.ctx.brokers.purgesForNode(node.id),
			...(() => {
				const purges = this.ctx.ai.purgesForNode(node.id);
				return purges.length > 0 ? { aiServerPurges: purges } : {};
			})(),
			...(() => {
				const standby = this.ctx.ai.standbyForNode(node.id);
				return standby.length > 0 ? { aiStandby: standby } : {};
			})(),
			...(() => {
				const gw = this.ctx.ai.gateway.desiredForNode(node.id, isIngress);
				return gw ? { aiGateway: gw } : {};
			})(),
			kubernetesPurges: this.ctx.kubernetes.purgesForNode(node.id),
			// Reset cloud shells whose home disk this node deletes (D236); absent while empty.
			...(() => {
				const purges = this.ctx.cloudShells.purgesForNode(node.id);
				return purges.length > 0 ? { cloudShellPurges: purges } : {};
			})(),
			kubernetesRoutes: this.ctx.kubernetes.routesForNode(node.id, isIngress, state.proxyAddress),
			// Public database listeners (D241): ingress nodes with `public-db` only, omitted while empty.
			...(() => {
				const listeners = this.ctx.databasePublicAccess.listenersForNode(node.id, isIngress, node.capabilitiesJson);
				return listeners.length > 0 ? { publicDatabases: listeners } : {};
			})(),
			kubernetesManifests: this.ctx.kubernetes.manifestsForNode(node.id),
			kubernetesComponentRequest: this.ctx.kubernetes.componentRequestForNode(node.id),
			kubernetesBackupTasks,
			mail: this.ctx.email.desiredForNode(node.id),
			identity: node.id === identityNodeId ? identityDesiredForNode(this.ctx, node.id) : null,
			domains: this.ctx.domains.desiredForProjects(servedProjectIds),
			// Ingress-set payload (H17/G5): listeners, TLS and the platform route on every member,
			// only while the flag is on and the agent declares `ingress-set` (gate strips it).
			...(ingressPayload ? { ingress: ingressPayload } : {}),
			// Control-plane HA (W9): the address list and highest epoch, only with CONTROL_STANDBY on.
			...(controlDesired ? { control: controlDesired } : {}),
			// Agent-plane HA (HA-PLANES H30/H33): isolated yoal-dataplane + autonomous primary discovery.
			...(featureEnabled(this.ctx.config, 'AGENT_DATAPLANE') && nodeHasCapability(node, AGENT_DATAPLANE_CAPABILITY)
				? {
						agentPlane: {
							dataplane: true,
							memberRpcPort: MEMBER_RPC_DEFAULT_PORT,
							consumerDiscovery:
								featureEnabled(this.ctx.config, 'DB_AUTO_PROMOTE') &&
								nodeHasCapability(node, DB_CONSUMER_DISCOVERY_CAPABILITY),
						},
					}
				: {}),
			serviceEndpoints: endpoints.serviceEndpointsForNode(node.id),
			readEndpoints: endpoints.readEndpointsForNode(node.id),
			...endpoints.gatewayNetworksForNode(node.id, workloadRows),
			nodeTrust: endpoints.nodeTrustForNode(node.id),
			serviceProviders: endpoints.serviceProvidersForNode(node.id),
			// Release phase (H25), only to an agent that declares it: the commands it must run once
			// and the images to pull before a rollout reaches it. The capability gate strips them
			// from older agents anyway; not computing them keeps their payload byte-identical.
			...(releasePhase
				? {
						releaseCommands: this.ctx.releaseCommands.tasksForNode(node.id),
						imagePrePulls: this.ctx.workloads.imagePrePullsForNode(node.id),
					}
				: {}),
			...(node.networkMode === 'external'
				? {}
				: {
						wireguard: (() => {
							const graph = this.overlayGraph();
							return buildWireguardState(node.id, graph.nodes, graph.cidr, graph.options);
						})(),
					}),
		}, capabilities(node.capabilitiesJson), featureFlagsForGate(this.ctx.config));
	}
}

function storageStatus(json: string | null): NodeStorageStatus | null {
	const parsed = nodeStorageStatusSchema.safeParse(parseJson(json, null));
	return parsed.success ? parsed.data : null;
}

function capabilities(json: string | null): string[] {
	const parsed = parseJson<unknown>(json, []);
	return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
}

const RESERVED_LABEL_PREFIX = 'yoal.io/';

/** Operator-set roles, or the mode/can_build derivation older rows rely on. */
export function rolesFor(row: Pick<typeof nodesTable.$inferSelect, 'mode' | 'canBuild' | 'rolesJson'>): NodeRole[] {
	const stored = parseJson<unknown>(row.rolesJson, null);
	if (Array.isArray(stored)) {
		const roles = [...new Set(stored.filter((value): value is NodeRole => nodeRoleSchema.safeParse(value).success))];
		if (roles.length > 0) return roles;
	}
	const base: NodeRole[] = row.mode === 'edge' ? ['ingress', 'control', 'compute', 'data'] : ['compute', 'data'];
	if (row.canBuild) base.push('build');
	return base;
}

function labelsFor(raw: string | null): Record<string, string> {
	const stored = parseJson<unknown>(raw, null);
	if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return {};
	const labels: Record<string, string> = {};
	for (const [key, value] of Object.entries(stored)) {
		if (key.startsWith(RESERVED_LABEL_PREFIX) || typeof value !== 'string') continue;
		labels[key] = value;
	}
	return labels;
}

/** Stored taints; anything unparsable is dropped rather than blocking placement. */
export function taintsFor(raw: string | null): NodeTaint[] {
	const parsed = nodeTaintsSchema.safeParse(parseJson<unknown>(raw, []));
	return parsed.success ? parsed.data : [];
}

/** Later taints replace earlier ones with the same key and effect. */
function mergeTaints(base: NodeTaint[], extra: NodeTaint[]): NodeTaint[] {
	const out = [...base];
	for (const taint of extra) {
		const at = out.findIndex((other) => other.key === taint.key && other.effect === taint.effect);
		if (at >= 0) out.splice(at, 1);
		out.push(taint);
	}
	return out;
}

/** Maintenance while it is on: set, and not past its end time (D452). */
export function maintenanceFor(
	row: { maintenanceReason: string | null; maintenanceSince: number | null; maintenanceUntil: number | null; maintenanceBy: string | null },
	now: number,
): NodeMaintenanceView | null {
	if (row.maintenanceSince === null || !row.maintenanceReason) return null;
	if (row.maintenanceUntil !== null && row.maintenanceUntil <= now) return null;
	return {
		reason: row.maintenanceReason,
		since: new Date(row.maintenanceSince).toISOString(),
		until: row.maintenanceUntil === null ? null : new Date(row.maintenanceUntil).toISOString(),
		by: row.maintenanceBy,
	};
}

function hardwareFor(raw: string | null): NodeHardware | null {
	const parsed = nodeHardwareSchema.safeParse(parseJson<unknown>(raw, null));
	return parsed.success ? parsed.data : null;
}

/** `yoal.io/*` labels derived from the hardware report; never operator-written. */
export function derivedLabelsFor(hardware: NodeHardware | null): Record<string, string> {
	if (!hardware) return {};
	const labels: Record<string, string> = {};
	if (hardware.arch) labels['yoal.io/arch'] = hardware.arch;
	if (hardware.virtualization) labels['yoal.io/virt'] = hardware.virtualization;
	if (hardware.gpus?.length) {
		labels['yoal.io/gpu'] = hardware.gpus.some((gpu) => /nvidia/i.test(gpu.name ?? '') || /10de/i.test(gpu.pciId ?? ''))
			? 'nvidia'
			: 'other';
		labels['yoal.io/gpu-count'] = String(hardware.gpus.length);
	}
	if (hardware.memoryBytes !== undefined)
		labels['yoal.io/memory-gb'] = String(Math.max(1, Math.round(hardware.memoryBytes / 1024 ** 3)));
	if (hardware.cpuModel) labels['yoal.io/cpu-model'] = hardware.cpuModel.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 63);
	return labels;
}

/** Validate and store a heartbeat's hardware block; a bad report never clears the last good one. */
function hardwarePatch(hardware: NodeHardware | undefined, now: number): Partial<typeof nodesTable.$inferInsert> {
	if (!hardware) return {};
	const parsed = nodeHardwareSchema.safeParse(hardware);
	if (!parsed.success)
		return { hardwareError: parsed.error.issues[0]?.message ?? 'Invalid hardware report', hardwareAt: now };
	return { hardwareJson: JSON.stringify(parsed.data), hardwareAt: now, hardwareError: null };
}

/** The stored edge report (D442), or null when absent or no longer valid. */
export function edgeStatusFor(raw: string | null): EdgeStatus | null {
	const parsed = edgeStatusSchema.safeParse(parseJson<unknown>(raw, null));
	return parsed.success ? parsed.data : null;
}

function wireguardStatusFor(raw: string | null): WireguardStatus | null {
	const parsed = wireguardStatusSchema.safeParse(parseJson<unknown>(raw, null));
	return parsed.success ? parsed.data : null;
}

/** `host` → `host:port`; an explicit port or a bracketed IPv6 with a port is kept. */
export function withPort(address: string, port: number): string {
	if (/^\[.*\]:\d+$/.test(address) || /^[^:\[\]]+:\d+$/.test(address)) return address;
	if (address.includes(':') && !address.startsWith('[')) return `[${address}]:${port}`;
	return `${address}:${port}`;
}

function wireguardStatusPatch(status: WireguardStatus | undefined, now: number): Partial<typeof nodesTable.$inferInsert> {
	if (!status) return {};
	const parsed = wireguardStatusSchema.safeParse(status);
	if (!parsed.success) return {};
	return { wgStatusJson: JSON.stringify(parsed.data), wgStatusAt: now };
}
