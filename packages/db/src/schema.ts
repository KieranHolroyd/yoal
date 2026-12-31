import { desc, sql } from 'drizzle-orm';
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * Yoal platform schema (SQLite; DESIGN §6.2, D9, D17). Better Auth owns the `user`,
 * `session`, `organization`, `member`, `apikey` and related tables; this file owns everything
 * Yoal adds. User/org ids are stored as text without declared foreign keys so the two
 * migration streams stay independent; `migrations/0001_init.sql` adds the real constraints.
 *
 * Timestamps are epoch milliseconds (integer) — SQLite has no date type and this keeps
 * ordering and arithmetic cheap.
 */

const now = () => Date.now();

export const nodes = sqliteTable(
	'nodes',
	{
		id: text('id').primaryKey(),
		name: text('name').notNull(),
		/** `edge` terminates ingress; `worker` is a named placement target. */
		mode: text('mode', { enum: ['edge', 'worker'] }).notNull().default('worker'),
		status: text('status', { enum: ['pending', 'online', 'offline', 'draining'] })
			.notNull()
			.default('pending'),
		publicAddress: text('public_address'),
		version: text('version'),
		agentVersion: text('agent_version'),
		tokenHash: text('token_hash').notNull(),
		desiredStateVersion: integer('desired_state_version').notNull().default(1),
		lastHeartbeatAt: integer('last_heartbeat_at'),
		statsJson: text('stats_json'),
		/** Memory budget for `yoal-workloads.slice` on this node (DESIGN §3.4.1). */
		sliceMemoryMb: integer('slice_memory_mb').notNull().default(1024),
		/** CPU weight for the workload slice; lower than yoal-cp/agent/caddy so apps yield first. */
		sliceCpuWeight: integer('slice_cpu_weight').notNull().default(200),
		/** This node is allowed to claim git build jobs (D3: the homelab Builder). */
		canBuild: integer('can_build', { mode: 'boolean' }).notNull().default(false),
		/** Failure domain: nodes in one zone share power, uplink and provider fate (CLUSTERING §3.2). */
		zone: text('zone').notNull().default('default'),
		/** The region the zone belongs to (HA-PLAN H26, 0132); `default` is the implicit one. */
		region: text('region').notNull().default('default'),
		/** Operator-set roles; NULL keeps the derivation from mode/can_build for older rows. */
		rolesJson: text('roles_json'),
		/** Operator labels for placement constraints (`owner=media`); never `yoal.io/*`. */
		labelsJson: text('labels_json'),
		/** Last hardware fact block (`NodeHardware`, CLUSTERING §3.1). */
		hardwareJson: text('hardware_json'),
		hardwareAt: integer('hardware_at'),
		/** Last parse/collection failure, surfaced on the node page; null when healthy. */
		hardwareError: text('hardware_error'),
		/** LAN address for direct peering inside one zone (C1). */
		lanEndpoint: text('lan_endpoint'),
		/** A named private network; nodes sharing one peer directly on `lanEndpoint` (D215). */
		privateNetwork: text('private_network'),
		/** CPU reservation budget in millis; null means no explicit cap (CLUSTERING §3.4). */
		cpuBudgetMillis: integer('cpu_budget_millis'),
		/** Managed overlay address (C1); null on external and pre-C1 nodes. */
		privateAddress: text('private_address'),
		privateCidr: text('private_cidr'),
		/** The node's WireGuard public key; the private key never leaves the node. */
		wgPublicKey: text('wg_public_key'),
		/** `yoal` managed, `external` host-provisioned/BYO, `edge` legacy edge interface. */
		networkMode: text('network_mode', { enum: ['yoal', 'external', 'edge'] }).notNull().default('external'),
		wgEndpoint: text('wg_endpoint'),
		wgListenPort: integer('wg_listen_port'),
		/** Last `wg show` peer health reported by the agent (public data only). */
		wgStatusJson: text('wg_status_json'),
		wgStatusAt: integer('wg_status_at'),
		/** Requested agent data/release-cache directory; null keeps the install default (D48). */
		storageDataDir: text('storage_data_dir'),
		/** Requested Builder scratch directory; null keeps the install default (D48). */
		storageBuildDir: text('storage_build_dir'),
		/** Last report from the node's yoal-storage.service (`NodeStorageStatus`). */
		storageStatusJson: text('storage_status_json'),
		/** Latest raw volume inventory (`VolumeInventory`), from which System → Disks & shares lists disk candidates. */
		diskInventoryJson: text('volume_inventory_json'),
		/** Capabilities from the last heartbeat (JSON array); `[]` for agents that predate them. */
		capabilitiesJson: text('capabilities_json'),
		/** Highest control-plane epoch this node has observed (HA-PLAN H21). Never decreases. */
		haEpoch: integer('ha_epoch').notNull().default(0),
		/** The desired-state version the node last reported applying (HA-PLAN W6 drift). */
		actualStateVersion: integer('actual_state_version'),
		/** When `actualStateVersion` last changed; the drift window counts from here. */
		actualStateAt: integer('actual_state_at'),
		/** The fleet certificate fingerprint the agent last reported (HA-PLAN H20, 0124). */
		certificateFingerprint: text('certificate_fingerprint'),
		/** Latest agent-plane dataplane/watchdog/cache status (`AgentPlaneReport`, HA-PLANES H30). */
		agentPlaneJson: text('agent_plane_json'),
		/** Container networks the node last said it serves endpoints on (JSON array, D522, 0175). */
		gatewayNetworksJson: text('gateway_networks_json'),
		/** Last `edge` heartbeat block (`EdgeStatus`, D442): Caddy validate/reload, groups, certificates (0157). */
		edgeStatusJson: text('edge_status_json'),
		edgeStatusAt: integer('edge_status_at'),
		/** Outstanding dashboard update target (D99); NULL when none is pending. */
		updateVersion: text('update_version'),
		/** Bumped on every update request, so a retry is a new task. */
		updateGeneration: integer('update_generation').notNull().default(0),
		updateRequestedAt: integer('update_requested_at'),
		/** The generation the agent reported as failed; equal to `updateGeneration` means failed. */
		updateFailedGeneration: integer('update_failed_generation').notNull().default(0),
		updateError: text('update_error'),
		/** Placement taints (`NodeTaint[]`, D454); null is none. */
		taintsJson: text('taints_json'),
		/** Maintenance mode (D452): set while on, with when, until and who. Never moves workloads. */
		maintenanceReason: text('maintenance_reason'),
		maintenanceSince: integer('maintenance_since'),
		maintenanceUntil: integer('maintenance_until'),
		maintenanceBy: text('maintenance_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('nodes_status_idx').on(t.status)],
);

/** Public node certificates issued by the per-install CA (C2); private keys stay on the node. */
export const nodeCertificates = sqliteTable('node_certificates', {
	nodeId: text('node_id').primaryKey(),
	serial: text('serial').notNull(),
	certPem: text('cert_pem').notNull(),
	caSerial: text('ca_serial'),
	issuedAt: integer('issued_at').notNull(),
	expiresAt: integer('expires_at').notNull(),
	revokedAt: integer('revoked_at'),
});

/**
 * The per-install CA (0118, HA-PLAN H24 "Trust"). `keySealed` is the CA private key sealed with the
 * platform master key; it is never selected by a view. One `active` row signs.
 */
export const nodeCa = sqliteTable('node_ca', {
	id: text('id').primaryKey(),
	state: text('state', { enum: ['active', 'previous', 'retired'] }).notNull().default('active'),
	certPem: text('cert_pem').notNull(),
	keySealed: text('key_sealed').notNull(),
	fingerprint: text('fingerprint').notNull(),
	subject: text('subject').notNull(),
	notBefore: integer('not_before').notNull(),
	notAfter: integer('not_after').notNull(),
	issuedCount: integer('issued_count').notNull().default(0),
	createdAt: integer('created_at').notNull().$defaultFn(now),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/**
 * Leaves the install CA signed from node CSRs (0118); public material only. A partial unique index
 * allows one unrevoked leaf per `(nodeId, publicKeySha256)`.
 */
export const nodeCaCertificates = sqliteTable(
	'node_ca_certificates',
	{
		serial: text('serial').primaryKey(),
		caId: text('ca_id').notNull(),
		nodeId: text('node_id').notNull(),
		certPem: text('cert_pem').notNull(),
		publicKeySha256: text('public_key_sha256').notNull(),
		reason: text('reason', { enum: ['enrol', 'renew', 'rekey'] }).notNull().default('enrol'),
		notBefore: integer('not_before').notNull(),
		notAfter: integer('not_after').notNull(),
		revokedAt: integer('revoked_at'),
		revokeReason: text('revoke_reason'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('node_ca_certificates_node_idx').on(t.nodeId, t.notAfter),
		index('node_ca_certificates_revoked_idx').on(t.revokedAt),
	],
);

/** One measured link between two nodes: the passive round trip and the last throughput test (D216). */
export const nodeLinks = sqliteTable(
	'node_links',
	{
		fromNodeId: text('from_node_id').notNull(),
		toNodeId: text('to_node_id').notNull(),
		/** `private` (shared private network), `direct` (public endpoint) or `relayed` (through a hub). */
		path: text('path').notNull().default('overlay'),
		rttMs: real('rtt_ms'),
		rttMinMs: real('rtt_min_ms'),
		rttMaxMs: real('rtt_max_ms'),
		lossPercent: real('loss_percent'),
		sampledAt: integer('sampled_at'),
		testId: text('test_id'),
		testStatus: text('test_status'),
		testError: text('test_error'),
		testStartedAt: integer('test_started_at'),
		testFinishedAt: integer('test_finished_at'),
		uploadBps: real('upload_bps'),
		downloadBps: real('download_bps'),
		testRttMs: real('test_rtt_ms'),
		testJitterMs: real('test_jitter_ms'),
		testBytes: integer('test_bytes'),
		testSeconds: real('test_seconds'),
		/** The running test's shared secret, listener port and shape; cleared when it ends. */
		testToken: text('test_token'),
		testPort: integer('test_port'),
		testStreams: integer('test_streams'),
		testRequestedSeconds: integer('test_requested_seconds'),
		testExpiresAt: integer('test_expires_at'),
		/** When the link first stopped answering; null while it answers. */
		downSince: integer('down_since'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.fromNodeId, t.toNodeId] })],
);

/** A node pair mesh mode tries directly, and how far it got (docs/CLUSTERING.md §4.7, D240). */
export const overlayMeshPairs = sqliteTable(
	'overlay_mesh_pairs',
	{
		nodeA: text('node_a').notNull(),
		nodeB: text('node_b').notNull(),
		/** `probing`, `direct` or `relayed`. */
		state: text('state').notNull(),
		since: integer('since').notNull(),
		attempts: integer('attempts').notNull().default(0),
		retryAt: integer('retry_at'),
		endpoints: text('endpoints').notNull().default(''),
		lastHandshakeAt: integer('last_handshake_at'),
		/** Why the pair last fell back to its hub, and when (D446, 0157); kept after it recovers. */
		lastError: text('last_error'),
		lastErrorAt: integer('last_error_at'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.nodeA, t.nodeB] })],
);

/** Public database access (docs/DATABASES.md §19, D241): one row per database ever exposed. */
export const databasePublicAccess = sqliteTable(
	'database_public_access',
	{
		databaseId: text('database_id').primaryKey(),
		orgId: text('org_id').notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
		/** Install-wide, from 24000–24999; kept while the database exists. */
		port: integer('port').notNull(),
		/** JSON `[{ cidr, label }]`. */
		rules: text('rules').notNull().default('[]'),
		allowAnywhere: integer('allow_anywhere', { mode: 'boolean' }).notNull().default(false),
		/** JSON `["dbc_…"]` (Postgres). */
		credentialIds: text('credential_ids').notNull().default('[]'),
		maxConnections: integer('max_connections').notNull().default(20),
		expiresAt: integer('expires_at'),
		version: integer('version').notNull().default(0),
		enabledAt: integer('enabled_at'),
		enabledBy: text('enabled_by'),
		disabledAt: integer('disabled_at'),
		/** `manual` or `expired`. */
		disabledReason: text('disabled_reason'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		updatedBy: text('updated_by'),
	},
	(t) => [uniqueIndex('database_public_access_port').on(t.port)],
);

/** What each ingress last reported for a database's public listener (D241). */
export const databasePublicAccessNodes = sqliteTable(
	'database_public_access_nodes',
	{
		databaseId: text('database_id').notNull(),
		nodeId: text('node_id').notNull(),
		state: text('state').notNull(),
		error: text('error'),
		open: integer('open').notNull().default(0),
		accepted: integer('accepted').notNull().default(0),
		refused: integer('refused').notNull().default(0),
		authFailures: integer('auth_failures').notNull().default(0),
		banned: integer('banned').notNull().default(0),
		version: integer('version').notNull().default(0),
		reportedAt: integer('reported_at').notNull(),
	},
	(t) => [primaryKey({ columns: [t.databaseId, t.nodeId] })],
);

/** Recent public access refusals, the last 200 per database (D241). */
export const databasePublicAccessEvents = sqliteTable(
	'database_public_access_events',
	{
		id: integer('id').primaryKey({ autoIncrement: true }),
		databaseId: text('database_id').notNull(),
		nodeId: text('node_id').notNull(),
		at: integer('at').notNull(),
		source: text('source').notNull(),
		reason: text('reason').notNull(),
		detail: text('detail'),
	},
	(t) => [index('database_public_access_events_db').on(t.databaseId, t.id)],
);

/**
 * Server resource history from heartbeat stats (D518): minute buckets (`m`, 48 h) and hour
 * buckets (`h`, 90 days). CPU, memory and load are running sums over `samples` with peaks;
 * disk is the last value of the bucket.
 */
export const nodeResourceHistory = sqliteTable(
	'node_resource_history',
	{
		nodeId: text('node_id').notNull(),
		resolution: text('resolution').notNull(),
		at: integer('at').notNull(),
		samples: integer('samples').notNull().default(0),
		cpuSum: real('cpu_sum').notNull().default(0),
		cpuMax: real('cpu_max'),
		memorySum: real('memory_sum').notNull().default(0),
		memoryMax: integer('memory_max'),
		memoryTotalBytes: integer('memory_total_bytes'),
		loadSum: real('load_sum').notNull().default(0),
		loadMax: real('load_max'),
		diskUsedBytes: integer('disk_used_bytes'),
		diskTotalBytes: integer('disk_total_bytes'),
	},
	(t) => [primaryKey({ columns: [t.nodeId, t.resolution, t.at] }), index('node_resource_history_at').on(t.resolution, t.at)],
);

/** A day of round-trip samples per ordered pair, one a minute, for the Fleet sparkline (D221). */
export const nodeLinkHistory = sqliteTable(
	'node_link_history',
	{
		fromNodeId: text('from_node_id').notNull(),
		toNodeId: text('to_node_id').notNull(),
		at: integer('at').notNull(),
		rttMs: real('rtt_ms'),
		lossPercent: real('loss_percent'),
	},
	(t) => [primaryKey({ columns: [t.fromNodeId, t.toNodeId, t.at] })],
);

/** The latest usage sample per copy, with the smoothed values the autoscaler reads (D219). */
export const workloadUsage = sqliteTable(
	'workload_usage',
	{
		copyId: text('copy_id').primaryKey(),
		workloadId: text('workload_id').notNull(),
		nodeId: text('node_id').notNull(),
		memoryBytes: integer('memory_bytes'),
		memoryBytesAvg: real('memory_bytes_avg'),
		/** Cumulative CPU time the unit has used, as systemd counts it. */
		cpuNanos: integer('cpu_nanos'),
		/** CPU in use between the last two samples, in millis (1000 = one core). */
		cpuMillis: real('cpu_millis'),
		cpuMillisAvg: real('cpu_millis_avg'),
		/** UTC day number of the current peaks; yesterday's are kept beside them. */
		peakDay: integer('peak_day'),
		memoryPeakBytes: integer('memory_peak_bytes'),
		cpuPeakMillis: real('cpu_peak_millis'),
		memoryPeakPrevBytes: integer('memory_peak_prev_bytes'),
		cpuPeakPrevMillis: real('cpu_peak_prev_millis'),
		sampledAt: integer('sampled_at').notNull(),
	},
	(t) => [index('workload_usage_workload_idx').on(t.workloadId)],
);

/** An app moving to another node together with its app volumes (SCALING §7). */
export const projectRelocations = sqliteTable(
	'project_relocations',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		workloadId: text('workload_id').notNull(),
		fromNodeId: text('from_node_id').notNull(),
		toNodeId: text('to_node_id').notNull(),
		/** stopping, snapshotting, restoring, done, failed or cancelled. */
		phase: text('phase').notNull(),
		detail: text('detail'),
		error: text('error'),
		/** `[{ volumeId, name, snapshotId, newVolumeId }]`. */
		volumesJson: text('volumes_json').notNull().default('[]'),
		/** The desired-state version that told the source node to stop the app. */
		quiesceVersion: integer('quiesce_version').notNull().default(0),
		stoppedAt: integer('stopped_at'),
		phaseStartedAt: integer('phase_started_at').notNull(),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [index('project_relocations_project_idx').on(t.projectId, t.createdAt)],
);

/** One autoscaling policy per project (D220). */
export const workloadScaling = sqliteTable('workload_scaling', {
	projectId: text('project_id').primaryKey(),
	orgId: text('org_id').notNull(),
	enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
	minReplicas: integer('min_replicas').notNull().default(1),
	maxReplicas: integer('max_replicas').notNull().default(3),
	metric: text('metric').notNull().default('cpu'),
	target: real('target').notNull().default(70),
	scaleDownMinutes: integer('scale_down_minutes').notNull().default(5),
	lastScaledAt: integer('last_scaled_at'),
	lastEvaluatedAt: integer('last_evaluated_at'),
	lastObserved: real('last_observed'),
	lastDesired: integer('last_desired'),
	lastReason: text('last_reason'),
	belowSince: integer('below_since'),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

export const workloadScaleEvents = sqliteTable(
	'workload_scale_events',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		fromReplicas: integer('from_replicas').notNull(),
		toReplicas: integer('to_replicas').notNull(),
		/** manual, autoscale or deploy. */
		reason: text('reason').notNull(),
		detail: text('detail'),
		actor: text('actor'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [index('workload_scale_events_project_idx').on(t.projectId, t.createdAt)],
);

/**
 * A fleet node update (CLUSTERING.md §3.11, D217): the control plane's signed release installed on
 * many nodes in waves. A `node.rollout` flow run drives it; this row is what every reader uses.
 */
export const nodeRollouts = sqliteTable(
	'node_rollouts',
	{
		id: text('id').primaryKey(),
		flowId: text('flow_id'),
		status: text('status', { enum: ['running', 'paused', 'succeeded', 'failed', 'cancelled'] })
			.notNull()
			.default('running'),
		phase: text('phase'),
		detail: text('detail'),
		targetVersion: text('target_version').notNull(),
		trigger: text('trigger', { enum: ['manual', 'auto'] }).notNull().default('manual'),
		optionsJson: text('options_json').notNull(),
		/** The waves: an array of arrays of node ids. A resume may append a retry wave. */
		planJson: text('plan_json').notNull(),
		/** Each node's progress (`RolloutNodeRecord[]` in core). */
		nodesJson: text('nodes_json').notNull(),
		currentWave: integer('current_wave').notNull().default(0),
		failures: integer('failures').notNull().default(0),
		waveStartedAt: integer('wave_started_at'),
		soakUntil: integer('soak_until'),
		error: text('error'),
		/** Pause before the next wave (D450: a platform rollback holds rollouts); null runs on. */
		holdReason: text('hold_reason'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('node_rollouts_status_idx').on(t.status, t.createdAt),
		index('node_rollouts_target_idx').on(t.targetVersion, t.trigger),
	],
);

/** One-click platform rollbacks (D450): handed to the control node's agent, never run by the control plane. */
export const platformRollbacks = sqliteTable(
	'platform_rollbacks',
	{
		id: text('id').primaryKey(),
		generation: integer('generation').notNull(),
		nodeId: text('node_id').notNull(),
		fromVersion: text('from_version').notNull(),
		toVersion: text('to_version').notNull(),
		databaseMode: text('database_mode', { enum: ['keep', 'restore'] }).notNull().default('keep'),
		state: text('state', { enum: ['requested', 'started', 'failed', 'done', 'superseded'] }).notNull().default('requested'),
		error: text('error'),
		pausedRolloutId: text('paused_rollout_id'),
		requestedBy: text('requested_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('platform_rollbacks_state_idx').on(t.state, t.createdAt)],
);

/** HA post-apply smoke tests (D451): one row per Turn on or Apply, with what a revert writes back. */
export const haVerifications = sqliteTable(
	'ha_verifications',
	{
		id: text('id').primaryKey(),
		kind: text('kind', { enum: ['flags', 'profile'] }).notNull(),
		state: text('state', { enum: ['running', 'passed', 'failed', 'reverted'] }).notNull().default('running'),
		baselineStateVersion: integer('baseline_state_version').notNull(),
		revertJson: text('revert_json').notNull(),
		checksJson: text('checks_json'),
		startedBy: text('started_by'),
		startedAt: integer('started_at').notNull(),
		deadlineAt: integer('deadline_at').notNull(),
		finishedAt: integer('finished_at'),
		revertedBy: text('reverted_by'),
	},
	(t) => [index('ha_verifications_started_idx').on(t.startedAt)],
);

/** A consumer-side loopback port for one remote database, storage instance or AI model server (C2). */
export const serviceEndpoints = sqliteTable(
	'service_endpoints',
	{
		id: text('id').primaryKey(),
		consumerNodeId: text('consumer_node_id').notNull(),
		serviceKind: text('service_kind', { enum: ['database', 'storage', 'ai'] }).notNull(),
		serviceId: text('service_id').notNull(),
		/** `primary` (the attachment), `pool` (its PgBouncer) or `read` (a stable read port). */
		role: text('role', { enum: ['primary', 'pool', 'read'] }).notNull().default('primary'),
		localPort: integer('local_port').notNull(),
		upstreamNodeId: text('upstream_node_id').notNull(),
		upstreamPort: integer('upstream_port').notNull(),
		/** Bumps on every re-point of the upstream; the local port never changes with it. */
		version: integer('version').notNull().default(0),
		/** A read endpoint's replica set (`node:port,…`); a change bumps `version` (0133). */
		upstreamsKey: text('upstreams_key'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('service_endpoints_consumer_port_idx').on(t.consumerNodeId, t.localPort),
		uniqueIndex('service_endpoints_pair_idx').on(t.consumerNodeId, t.serviceKind, t.serviceId, t.role),
		index('service_endpoints_upstream_idx').on(t.upstreamNodeId),
	],
);

/** Platform-level network filesystem definitions (C3); credentials are an opaque reference. */
export const shares = sqliteTable(
	'shares',
	{
		id: text('id').primaryKey(),
		name: text('name').notNull(),
		protocol: text('protocol', { enum: ['nfs', 'smb'] }).notNull(),
		server: text('server').notNull(),
		exportPath: text('export_path').notNull(),
		zone: text('zone').notNull().default('default'),
		readOnly: integer('read_only', { mode: 'boolean' }).notNull().default(true),
		/** SMB 3 encryption on the wire (`seal`, 0150). */
		encrypt: integer('encrypt', { mode: 'boolean' }).notNull().default(false),
		credentialsRef: text('credentials_ref'),
		/** Sealed (platform key) JSON `{ username, password, domain? }` for SMB; never returned. */
		credentialsSealed: text('credentials_sealed'),
		/** The SMB username, kept in clear for display. */
		credentialsUsername: text('credentials_username'),
		/** Bumped on a definition or credential change so nodes remount (0067). */
		generation: integer('generation').notNull().default(1),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('shares_name_idx').on(t.name)],
);

/** Where a share is mounted, and the disk the mount became (0067, D169). */
export const shareMounts = sqliteTable(
	'share_mounts',
	{
		id: text('id').primaryKey(),
		shareId: text('share_id').notNull(),
		nodeId: text('node_id').notNull(),
		status: text('status', { enum: ['pending', 'mounted', 'failed', 'unmounting'] }).notNull().default('pending'),
		message: text('message'),
		/** Register the mount as a disk with this name once mounted (D169). */
		diskName: text('volume_name'),
		/** The disk the mount became. */
		diskId: text('volume_id'),
		mountedAt: integer('mounted_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('share_mounts_share_node_idx').on(t.shareId, t.nodeId), index('share_mounts_node_idx').on(t.nodeId)],
);

export const shareGrants = sqliteTable(
	'share_grants',
	{
		shareId: text('share_id').notNull(),
		orgId: text('org_id').notNull(),
		mode: text('mode', { enum: ['ro', 'rw'] }).notNull().default('ro'),
		pathPrefix: text('path_prefix').notNull().default(''),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.shareId, t.orgId] }), index('share_grants_org_idx').on(t.orgId)],
);

/** One spread copy of a workload (C4); the base workload keeps its single-node expansion. */
export const workloadReplicas = sqliteTable(
	'workload_replicas',
	{
		id: text('id').primaryKey(),
		workloadId: text('workload_id').notNull(),
		projectId: text('project_id').notNull(),
		nodeId: text('node_id').notNull(),
		replicaIndex: integer('replica_index').notNull(),
		status: text('status', { enum: ['pending', 'starting', 'running', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		placementReason: text('placement_reason'),
		/** The deployment this copy still runs during a rollout; null means the workload's own. */
		deploymentId: text('deployment_id'),
		/** Desired-state version the copy must converge to before its `running` report counts. */
		appliedVersion: integer('applied_version'),
		rolledAt: integer('rolled_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('workload_replicas_index_idx').on(t.workloadId, t.replicaIndex),
		index('workload_replicas_node_idx').on(t.nodeId),
		index('workload_replicas_project_idx').on(t.projectId),
	],
);

/** Managed database replicas (C7); the `databases` row remains the primary. */
export const databaseReplicas = sqliteTable(
	'database_replicas',
	{
		id: text('id').primaryKey(),
		databaseId: text('database_id').notNull(),
		nodeId: text('node_id').notNull(),
		status: text('status', { enum: ['pending', 'streaming', 'lagging', 'lost', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		replayLsn: text('replay_lsn'),
		lagBytes: integer('lag_bytes'),
		lagSeconds: real('lag_seconds'),
		slot: text('slot'),
		primaryGeneration: integer('primary_generation').notNull().default(0),
		/** Loopback port the replica publishes on its node (0069). */
		hostPort: integer('host_port'),
		/** Disk on the replica's node; null is the system disk. */
		diskId: text('volume_id'),
		mode: text('mode', { enum: ['async', 'sync'] }).notNull().default('async'),
		/** Last problem the primary or the replica node reported. */
		message: text('message'),
		sentLsn: text('sent_lsn'),
		/** When the primary last reported this replica's slot. */
		reportedAt: integer('reported_at'),
		/** Delete requested: the replica stops, its node purges the data dir, the primary drops the slot. */
		removingAt: integer('removing_at'),
		/** The replica's node confirmed the data dir is gone. */
		purgedAt: integer('purged_at'),
		/** Re-add a fresh replica on the same node once this one is purged (after a promotion). */
		rebuildOnPurge: integer('rebuild_on_purge', { mode: 'boolean' }).notNull().default(false),
		/** Old primary data dir to adopt by pg_rewind (HA-PLAN W10); null for a normal replica. */
		rewindFromDatabaseId: text('rewind_from_database_id'),
		rewindRequestedAt: integer('rewind_requested_at'),
		rewindDoneAt: integer('rewind_done_at'),
		/** The helper could not rewind and deleted the dir; the replica bootstraps instead. */
		rewindFallback: integer('rewind_fallback', { mode: 'boolean' }).notNull().default(false),
		rewindError: text('rewind_error'),
		/** Added by a node drain to take over from this replica id on the draining node (0147). */
		replacesId: text('replaces_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('database_replicas_pair_idx').on(t.databaseId, t.nodeId),
		index('database_replicas_node_idx').on(t.nodeId),
	],
);

/** Failover attempts (C7/C8); append-only history with measured outcome. */
export const databaseFailovers = sqliteTable(
	'database_failovers',
	{
		id: text('id').primaryKey(),
		databaseId: text('database_id').notNull(),
		fromNodeId: text('from_node_id'),
		toNodeId: text('to_node_id').notNull(),
		generation: integer('generation').notNull(),
		status: text('status', { enum: ['pending', 'promoting', 'completed', 'failed', 'rolled-back'] })
			.notNull()
			.default('pending'),
		reason: text('reason'),
		startedAt: integer('started_at').notNull(),
		finishedAt: integer('finished_at'),
		/** The replica being promoted (0069). */
		replicaId: text('replica_id'),
		/** `failover` for an unplanned promotion, `switchover` for a planned one (0128). */
		kind: text('kind', { enum: ['failover', 'switchover'] }).notNull().default('failover'),
		/** How the promotion started: manual, W11 automatic, or a drill (0129). */
		promotionSource: text('promotion_source', { enum: ['manual', 'auto', 'drill'] }).notNull().default('manual'),
		/** Evidence the promotion relied on, as JSON (0129). */
		evidenceJson: text('evidence_json').notNull().default('{}'),
		/** The primary's LSN after writes stopped (planned switchover, 0128). */
		drainLsn: text('drain_lsn'),
		/** `drain` | `resume` | `promote`, for the switchover surface (0128). */
		switchoverStep: text('switchover_step'),
		switchoverStartedAt: integer('switchover_started_at'),
		/** Counts switchover drain/resume/promote attempts, so a retry is a new task version (0128). */
		switchoverAttempt: integer('switchover_attempt').notNull().default(0),
		/** When the promotion task was first handed to the replica's node; null means never. */
		promotionIssuedAt: integer('promotion_issued_at'),
		/** The old primary was rewound (or rebuilt) and no longer needs handling (0128). */
		rewoundAt: integer('rewound_at'),
		/** `rewound` re-attached the old copy; `rebuild` needs a fresh replica there (0128). */
		rewindStatus: text('rewind_status', { enum: ['rewound', 'rebuild'] }),
		/** The replica row on the old primary's node that receives the rewound copy (0128). */
		rewindReplicaId: text('rewind_replica_id'),
		/** State version the fence was issued at; the old node confirms at or after it. */
		fenceVersion: integer('fence_version'),
		fencedAt: integer('fenced_at'),
		promotedAt: integer('promoted_at'),
		/** When the database lease was last taken at the promoted generation (0128 review). */
		leaseTakenAt: integer('lease_taken_at'),
		/** `pg_ctl promote` succeeded, even if the hand-over/re-point has not finished (0128 review). */
		promotionSucceededAt: integer('promotion_succeeded_at'),
		/** The old primary's data dir was deleted on its node. */
		oldPurgedAt: integer('old_purged_at'),
		/** The promoted replica's leftover directory was deleted. */
		replicaPurgedAt: integer('replica_purged_at'),
		message: text('message'),
	},
	(t) => [
		index('database_failovers_database_idx').on(t.databaseId, t.startedAt),
		index('database_failovers_status_idx').on(t.status),
	],
);

/** Replication role password and apply state per primary (C7, 0069). */
export const databaseReplication = sqliteTable('database_replication', {
	databaseId: text('database_id').primaryKey(),
	secretSealed: text('secret_sealed').notNull(),
	appliedVersion: text('applied_version'),
	appliedAt: integer('applied_at'),
	error: text('error'),
	createdAt: integer('created_at').notNull().$defaultFn(now),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/** Failover controller history (C8, migration 0060); see `@yoal/contracts` FailoverEventView. */
export const failoverEvents = sqliteTable(
	'failover_events',
	{
		id: text('id').primaryKey(),
		kind: text('kind', { enum: ['replica', 'ingress', 'database', 'lease'] }).notNull(),
		status: text('status', {
			enum: ['queued', 'in-progress', 'completed', 'failed', 'blocked', 'expired', 'cancelled', 'manual'],
		}).notNull(),
		stage: text('stage', { enum: ['detect', 'decide', 'fence', 'promote', 'repoint', 'heal', 'complete'] })
			.notNull()
			.default('detect'),
		subjectId: text('subject_id').notNull(),
		subjectName: text('subject_name'),
		orgId: text('org_id'),
		fromNodeId: text('from_node_id'),
		toNodeId: text('to_node_id'),
		reason: text('reason').notNull().default(''),
		epoch: integer('epoch').notNull().default(0),
		/** Database failovers: the primary generation the promotion moves to. */
		generation: integer('generation'),
		detectedAt: integer('detected_at').notNull(),
		/** When the controller wrote the change; rate limits and the completion timeout count from it. */
		appliedAt: integer('applied_at'),
		updatedAt: integer('updated_at').notNull(),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('failover_events_status_idx').on(t.status, t.updatedAt),
		index('failover_events_subject_idx').on(t.kind, t.subjectId, t.fromNodeId),
		index('failover_events_detected_idx').on(t.detectedAt),
		index('failover_events_kind_applied_idx').on(t.kind, t.appliedAt),
	],
);

/** Bucket replication from a source storage instance to a passive target (C9). */
export const storageReplication = sqliteTable(
	'storage_replication',
	{
		id: text('id').primaryKey(),
		sourceId: text('source_id').notNull(),
		targetId: text('target_id').notNull(),
		mode: text('mode', { enum: ['bucket'] }).notNull().default('bucket'),
		status: text('status', {
			enum: ['pending', 'linking', 'syncing', 'protected', 'lagging', 'failed', 'stopped'],
		})
			.notNull()
			.default('pending'),
		lastSyncAt: integer('last_sync_at'),
		lagSeconds: real('lag_seconds'),
		/** Scoped key the runner uses on the peer instance (0059); the secret is sealed. */
		accessKeyId: text('access_key_id'),
		secretSealed: text('secret_sealed'),
		lastError: text('last_error'),
		lastAttemptAt: integer('last_attempt_at'),
		/** First pass that finished with nothing pending; RPO is unbounded before it. */
		initialSyncAt: integer('initial_sync_at'),
		pendingObjects: integer('pending_objects'),
		objectsCopied: integer('objects_copied').notNull().default(0),
		bytesCopied: integer('bytes_copied').notNull().default(0),
		/** Latest per-bucket report from the runner. */
		bucketsJson: text('buckets_json'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('storage_replication_pair_idx').on(t.sourceId, t.targetId),
		index('storage_replication_target_idx').on(t.targetId),
	],
);

export const nodeJoinTokens = sqliteTable(
	'node_join_tokens',
	{
		id: text('id').primaryKey(),
		tokenHash: text('token_hash').notNull(),
		nodeName: text('node_name'),
		createdBy: text('created_by').notNull(),
		expiresAt: integer('expires_at').notNull(),
		usedAt: integer('used_at'),
		usedByNodeId: text('used_by_node_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		/** JSON array of the roles a join with this token may request (0135); null allows none. */
		rolesJson: text('roles_json'),
		/** Labels and taints the joining node starts with (D454, 0157). */
		labelsJson: text('labels_json'),
		taintsJson: text('taints_json'),
	},
	(t) => [
		uniqueIndex('node_join_tokens_hash_idx').on(t.tokenHash),
		index('node_join_tokens_used_by_node_idx').on(t.usedByNodeId),
	],
);

/**
 * Disks (docs/STORAGE.md, D169): a mounted filesystem on one node that Yoal may store data on.
 * The SQL table keeps its 0010 name. `source_key` is the stable node-reported identity
 * (`fs:<UUID>`, `zfs:pool/dataset`, `nfs:host:/export`); `mount_uuid` is set when Yoal mounts the
 * filesystem itself at /mnt/yoal-disks/<name>. Names are unique per node.
 */
export const disks = sqliteTable(
	'node_volumes',
	{
		id: text('id').primaryKey(),
		nodeId: text('node_id').notNull(),
		name: text('name').notNull(),
		kind: text('kind', { enum: ['filesystem', 'lvm', 'mdadm', 'zfs', 'luks', 'nfs', 'cifs'] })
			.notNull()
			.default('filesystem'),
		sourceKey: text('source_key').notNull(),
		mountPath: text('mount_path').notNull(),
		fsType: text('fs_type').notNull(),
		remote: integer('remote', { mode: 'boolean' }).notNull().default(false),
		/** `fast` or `bulk`; derived from the hardware on every report unless `tierSet` (0083). */
		tier: text('tier', { enum: ['fast', 'bulk'] }).notNull().default('bulk'),
		tierSet: integer('tier_set', { mode: 'boolean' }).notNull().default(false),
		/** Filesystem UUID when Yoal mounts it (the node's `diskMounts`); null for a mount Yoal found. */
		mountUuid: text('mount_uuid'),
		/** `pending` until a Yoal mount appears; `removing` while the node unmounts it. */
		status: text('status', { enum: ['pending', 'ready', 'missing', 'failed', 'removing'] })
			.notNull()
			.default('pending'),
		message: text('message'),
		sizeBytes: integer('size_bytes'),
		freeBytes: integer('free_bytes'),
		statsAt: integer('stats_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('node_volumes_node_name_idx').on(t.nodeId, t.name),
		uniqueIndex('node_volumes_node_source_idx').on(t.nodeId, t.sourceKey),
		index('node_volumes_node_idx').on(t.nodeId),
	],
);

/** Benchmarks of disks (docs/STORAGE.md §5.1, 0070); the latest per disk is shown. */
export const diskProfiles = sqliteTable(
	'volume_profiles',
	{
		id: text('id').primaryKey(),
		diskId: text('volume_id').notNull(),
		nodeId: text('node_id').notNull(),
		status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] }).notNull().default('queued'),
		method: text('method', { enum: ['fio', 'dd'] }),
		sizeMb: integer('size_mb').notNull(),
		runtimeSeconds: integer('runtime_seconds').notNull(),
		seqReadMBps: real('seq_read_mbps'),
		seqWriteMBps: real('seq_write_mbps'),
		randReadIops: integer('rand_read_iops'),
		randWriteIops: integer('rand_write_iops'),
		syncWriteIops: integer('sync_write_iops'),
		syncWriteLatencyUs: integer('sync_write_latency_us'),
		direct: integer('direct', { mode: 'boolean' }),
		notesJson: text('notes_json'),
		error: text('error'),
		requestedBy: text('requested_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [index('volume_profiles_volume_idx').on(t.diskId, t.createdAt), index('volume_profiles_node_status_idx').on(t.nodeId, t.status), index('volume_profiles_status_created_idx').on(t.status, t.createdAt)],
);

/** Disk pools (docs/POOLFS.md §7, D268, 0145): one `yoal-pool` filesystem over several disks. */
export const diskPools = sqliteTable(
	'disk_pools',
	{
		id: text('id').primaryKey(),
		name: text('name').notNull(),
		/** The tier the mounted pool counts as when it is a storage target. */
		tier: text('tier', { enum: ['fast', 'bulk'] }).notNull().default('fast'),
		state: text('state', { enum: ['pending', 'ready', 'degraded', 'failed', 'removing'] }).notNull().default('pending'),
		message: text('message'),
		/** The `yoal-pool` release the pool runs; moved only by an explicit upgrade. */
		version: text('version').notNull(),
		/** Bumped by every change that needs the daemons restarted. */
		generation: integer('generation').notNull().default(1),
		tieringJson: text('tiering_json').notNull(),
		minFreeGb: integer('min_free_gb').notNull().default(10),
		leaseSeconds: integer('lease_seconds').notNull().default(10),
		syncTimeoutSeconds: integer('sync_timeout_seconds').notNull().default(5),
		/** Cluster port on every member, unique per install (19940–19999). */
		port: integer('port').notNull(),
		/** Sealed cluster token; only `/api/agent/pool-state` opens it. */
		tokenSealed: text('token_sealed'),
		/** The disk row the mounted pool is registered as on its primary node. */
		diskId: text('disk_id'),
		/** A witness outside Yoal (0146): its name and IP address; it listens on `port`. */
		witnessName: text('witness_name'),
		witnessHost: text('witness_host'),
		/** The member whose daemon holds the lease after a failover (0146); null = the configured primary. */
		actingNodeId: text('acting_node_id'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('disk_pools_name_idx').on(t.name), uniqueIndex('disk_pools_port_idx').on(t.port)],
);

export const diskPoolMembers = sqliteTable(
	'disk_pool_members',
	{
		poolId: text('pool_id').notNull(),
		nodeId: text('node_id').notNull(),
		role: text('role', { enum: ['primary', 'replica', 'witness'] }).notNull(),
		mode: text('mode', { enum: ['sync', 'async'] }).notNull().default('async'),
		network: text('network', { enum: ['overlay', 'private'] }).notNull().default('overlay'),
		/** The node's last `PoolStatus` for this pool. */
		statusJson: text('status_json'),
		statusAt: integer('status_at'),
	},
	(t) => [primaryKey({ columns: [t.poolId, t.nodeId] }), index('disk_pool_members_node_idx').on(t.nodeId)],
);

/** A disk is in at most one pool; while it is, nothing else is placed on it directly. */
export const diskPoolBranches = sqliteTable(
	'disk_pool_branches',
	{
		diskId: text('disk_id').primaryKey(),
		poolId: text('pool_id').notNull(),
		nodeId: text('node_id').notNull(),
		/** Leaving the pool: the daemon empties it, then the row goes (0146). */
		draining: integer('draining', { mode: 'boolean' }).notNull().default(false),
	},
	(t) => [index('disk_pool_branches_pool_idx').on(t.poolId)],
);

/** Pool speed tests (D264): `disk` through the mount, `net` between two members. */
export const diskPoolBenches = sqliteTable(
	'disk_pool_benches',
	{
		id: text('id').primaryKey(),
		poolId: text('pool_id').notNull(),
		kind: text('kind', { enum: ['disk', 'net'] }).notNull(),
		/** Disk: the node tested. Net: the node that measures. */
		fromNodeId: text('from_node_id').notNull(),
		/** Net: the node that listens. */
		toNodeId: text('to_node_id'),
		status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed'] }).notNull().default('queued'),
		/** Net: the listener's status (`queued` until it reports `running`). */
		serveStatus: text('serve_status', { enum: ['queued', 'running', 'succeeded', 'failed'] }),
		resultJson: text('result_json'),
		error: text('error'),
		requestedBy: text('requested_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [index('disk_pool_benches_pool_idx').on(t.poolId, t.createdAt)],
);

/** Default storage target per kind of service: `system`, `fast` or `bulk` (0083). */
export const storageDefaults = sqliteTable('storage_defaults', {
	kind: text('kind').primaryKey(),
	target: text('target', { enum: ['system', 'fast', 'bulk'] }).notNull(),
	updatedBy: text('updated_by').notNull(),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/**
 * Credentials for external container registries (docs/REGISTRY.md R2, 0069). One per registry
 * host per org; the password is sealed with the org key and only leaves through activation.
 */
export const registryCredentials = sqliteTable(
	'registry_credentials',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		/** Normalised host, e.g. `ghcr.io`, `docker.io`, `registry.example.com:5000`. */
		registry: text('registry').notNull(),
		username: text('username').notNull(),
		passwordSealed: text('password_sealed').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		lastUsedAt: integer('last_used_at'),
	},
	(t) => [
		uniqueIndex('registry_credentials_org_name_idx').on(t.orgId, t.name),
		uniqueIndex('registry_credentials_org_registry_idx').on(t.orgId, t.registry),
	],
);

/** Repositories in the platform registry (docs/REGISTRY.md G1, 0072); content lives in zot. */
export const registryRepositories = sqliteTable(
	'registry_repositories',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		/** `<org slug>/<name>`, exactly as pushed. */
		name: text('name').notNull(),
		projectId: text('project_id'),
		pushes: integer('pushes').notNull().default(0),
		lastTag: text('last_tag'),
		lastDigest: text('last_digest'),
		lastPushAt: integer('last_push_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		/** Deploy on push (0073): a push of `deployTag` deploys the image to this project. */
		deployProjectId: text('deploy_project_id'),
		deployTag: text('deploy_tag'),
		/** Sampled size of the repository's images (0075). */
		bytes: integer('bytes').notNull().default(0),
		bytesSampledAt: integer('bytes_sampled_at'),
		/** Per-repository retention override (0157, D396); null follows the registry's defaults. */
		retentionJson: text('retention_json'),
	},
	(t) => [uniqueIndex('registry_repositories_name_idx').on(t.name), index('registry_repositories_org_idx').on(t.orgId)],
);

/** CI identities allowed to use the registry without a secret (G3, 0076): GitHub Actions OIDC. */
export const registryOidcTrusts = sqliteTable(
	'registry_oidc_trusts',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		/** `github` (Actions OIDC) or `gitlab` (CI `id_tokens`, D178). */
		provider: text('provider', { enum: ['github', 'gitlab'] }).notNull().default('github'),
		/** `owner/repo` (GitHub `repository` claim) or a GitLab `project_path`. */
		subjectRepository: text('subject_repository').notNull(),
		/** Optional glob on the `ref` claim, e.g. `refs/heads/main` or `refs/tags/*`. */
		subjectRef: text('subject_ref'),
		/** `<org>/<name>` or `<org>/*` in the trusting org's namespace. */
		repository: text('repository').notNull(),
		push: integer('push', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		/** Token issuer for `gitlab` trusts (the GitLab base URL); null for GitHub (0094). */
		issuer: text('issuer'),
	},
	(t) => [index('registry_oidc_trusts_subject_idx').on(t.provider, t.subjectRepository), index('registry_oidc_trusts_org_idx').on(t.orgId)],
);

/** Deployment pins (R11, 0073): the hidden `yoal-d-<deployment>` tag on a deployment's digest. */
export const registryPins = sqliteTable(
	'registry_pins',
	{
		deploymentId: text('deployment_id').primaryKey(),
		repository: text('repository').notNull(),
		digest: text('digest').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [index('registry_pins_repository_idx').on(t.repository)],
);

/**
 * Project-owned application volumes (plan 07, docs/VOLUMES.md). Distinct from `node_volumes`:
 * an app volume is the user-facing resource a workload mounts, on a disk or the helper's state
 * directory (the system disk). The host path is derived on the node and never stored here.
 */
export const appVolumes = sqliteTable(
	'app_volumes',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		name: text('name').notNull(),
		nodeId: text('node_id').notNull(),
		backing: text('backing', { enum: ['node_volume', 'state_dir'] }).notNull().default('state_dir'),
		/** Disk for `backing: node_volume` (D169). */
		diskId: text('node_volume_id'),
		/** Quota and disk-admission input. */
		sizeMb: integer('size_mb').notNull(),
		/** Latest helper usage sample; null until the node reports one. */
		usedBytes: integer('used_bytes'),
		/** When the node measured `usedBytes` (epoch ms). */
		usedAt: integer('used_at'),
		/** Last attached mount path, for display; attachments carry the authoritative value. */
		mountPath: text('mount_path').notNull().default(''),
		status: text('status', { enum: ['pending', 'ready', 'missing', 'failed', 'deleting'] })
			.notNull()
			.default('pending'),
		message: text('message'),
		singleWriter: integer('single_writer', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		deletedAt: integer('deleted_at'),
		/** Soft-deleted volumes keep their data until this point (seven days). */
		purgeAt: integer('purge_at'),
		/** Set once the trash window is over: the node deletes the directory, then the row goes. */
		purgeRequestedAt: integer('purge_requested_at'),
		/** Snapshot being restored into this (new) volume; null once the restore settled. */
		restoreSnapshotId: text('restore_snapshot_id'),
		/** Where this volume's snapshots go (0144, D255); null follows the org/platform defaults. */
		backupTargetId: text('backup_target_id'),
	},
	(t) => [
		uniqueIndex('app_volumes_project_name_idx').on(t.projectId, t.name),
		index('app_volumes_project_idx').on(t.projectId),
		index('app_volumes_node_idx').on(t.nodeId),
		index('app_volumes_deleted_idx').on(t.deletedAt),
	],
);

export const appVolumeAttachments = sqliteTable(
	'app_volume_attachments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		volumeId: text('volume_id').notNull(),
		workloadId: text('workload_id').notNull(),
		environment: text('environment').notNull().default('production'),
		mountPath: text('mount_path').notNull(),
		readOnly: integer('read_only', { mode: 'boolean' }).notNull().default(false),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('app_volume_attachments_volume_idx').on(t.volumeId, t.workloadId, t.environment),
		uniqueIndex('app_volume_attachments_mount_idx').on(t.workloadId, t.environment, t.mountPath),
		index('app_volume_attachments_project_idx').on(t.projectId),
		index('app_volume_attachments_workload_idx').on(t.workloadId),
	],
);

export const appVolumeSnapshots = sqliteTable(
	'app_volume_snapshots',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		volumeId: text('volume_id').notNull(),
		/** Backup target (plan 05); null while queued or after the target was removed. */
		targetId: text('target_id'),
		objectKey: text('object_key').notNull(),
		sizeBytes: integer('size_bytes'),
		checksum: text('checksum'),
		pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
		status: text('status', { enum: ['pending', 'running', 'ok', 'failed'] })
			.notNull()
			.default('pending'),
		error: text('error'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		expiresAt: integer('expires_at'),
		restoreVerifiedAt: integer('restore_verified_at'),
		label: text('label'),
		/** How the node made the copy: `reflink`, `paused`, `idle` or `live`; null until it ran. */
		method: text('method'),
		/** Whether the writer was paused for a consistent copy. */
		quiesce: integer('quiesce', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by'),
		finishedAt: integer('finished_at'),
		/** Name of the target when the snapshot was queued, kept after the target is deleted. */
		targetName: text('target_name'),
		/** Location snapshot (`BackupLocationSnapshot`) of where the archive was written; no credentials. */
		locationJson: text('location_json'),
	},
	(t) => [
		index('app_volume_snapshots_volume_idx').on(t.volumeId, t.createdAt),
		index('app_volume_snapshots_status_idx').on(t.status),
	],
);

/**
 * One-time codes for `yoal login --web`. The CLI generates a PKCE verifier, the dashboard
 * approves the request and redirects the code to loopback, and the CLI exchanges it for an API
 * key. Only the hash is stored, the code expires quickly, and each code can be redeemed once.
 */
export const cliLoginCodes = sqliteTable(
	'cli_login_codes',
	{
		codeHash: text('code_hash').primaryKey(),
		userId: text('user_id').notNull(),
		redirectUri: text('redirect_uri').notNull(),
		codeChallenge: text('code_challenge').notNull(),
		expiresAt: integer('expires_at').notNull(),
		usedAt: integer('used_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [index('cli_login_codes_expires_idx').on(t.expiresAt)],
);

export const projects = sqliteTable(
	'projects',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		slug: text('slug').notNull(),
		name: text('name').notNull(),
		runtime: text('runtime', { enum: ['static', 'process', 'container'] })
			.notNull()
			.default('static'),
		/**
		 * Effective tier, including the fourth one (D110): a function stores `runtime = "process"`
		 * here as `"function"` so the legacy CHECK keeps accepting the row. NULL on pre-0039 rows.
		 */
		runtimeName: text('runtime_name', { enum: ['static', 'process', 'container', 'function', 'compose'] }),
		/** `edge`, `auto`, or a specific node id. */
		placement: text('placement').notNull().default('edge'),
		/** Optional constraint spec (`PlacementSpec`); the shorthand above still wins when null. */
		placementJson: text('placement_json'),
		productionDeploymentId: text('production_deployment_id'),
		productionAccess: text('production_access', { enum: ['public', 'password', 'platform'] })
			.notNull()
			.default('public'),
		previewAccess: text('preview_access', { enum: ['public', 'password', 'platform'] })
			.notNull()
			.default('platform'),
		/**
		 * Yoal Access policy ids (IAM.md I25). Present = the scope's effective mode is `access`;
		 * the legacy mode column stores `platform` so older agents fail closed.
		 */
		productionAccessPolicyId: text('production_access_policy_id'),
		previewAccessPolicyId: text('preview_access_policy_id'),
		/**
		 * Legacy shared password hash (one per project, both scopes). Superseded by the per-scope
		 * hashes below (0054); no longer read or written, kept because migrations are additive.
		 */
		accessSecretHash: text('access_secret_hash'),
		/** Hashed password (scrypt) for production in `password` mode. Never returned by the API. */
		productionPasswordHash: text('production_password_hash'),
		/** Hashed password (scrypt) for previews in `password` mode. Never returned by the API. */
		previewPasswordHash: text('preview_password_hash'),
		/**
		 * Visitor-session epoch. "Sign out everyone" bumps it, which rotates the project's site key, so
		 * every cookie and callback token signed with the old key stops verifying on the agents.
		 */
		siteSessionEpoch: integer('site_session_epoch').notNull().default(0),
		/** Last parsed site config, used to compile routes before a deployment exists. */
		siteConfigJson: text('site_config_json'),
		/** Tier 2/3 runtime spec applied to new deployments (validated by @yoal/contracts). */
		workloadJson: text('workload_json'),
		/** Variable overrides every preview deployment gets (D384, `envOverridesSchema`); NULL = none. */
		previewEnvOverridesJson: text('preview_env_overrides_json'),
		createdBy: text('created_by').notNull(),
		deletedAt: integer('deleted_at'),
		purgeAt: integer('purge_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('projects_slug_idx').on(t.slug),
		index('projects_org_idx').on(t.orgId),
		index('projects_deleted_idx').on(t.deletedAt),
	],
);

export const slugRedirects = sqliteTable(
	'slug_redirects',
	{
		id: text('id').primaryKey(),
		fromSlug: text('from_slug').notNull(),
		projectId: text('project_id').notNull(),
		orgId: text('org_id').notNull(),
		expiresAt: integer('expires_at').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('slug_redirects_from_idx').on(t.fromSlug)],
);

export const uploadSessions = sqliteTable(
	'upload_sessions',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		kind: text('kind', { enum: ['inline', 'presigned'] }).notNull(),
		status: text('status', { enum: ['pending', 'finalized', 'expired', 'failed'] })
			.notNull()
			.default('pending'),
		objectKey: text('object_key').notNull(),
		storage: text('storage', { enum: ['local', 'r2'] }).notNull(),
		fileCount: integer('file_count'),
		totalBytes: integer('total_bytes'),
		sha256: text('sha256'),
		error: text('error'),
		createdBy: text('created_by').notNull(),
		expiresAt: integer('expires_at').notNull(),
		finalizedAt: integer('finalized_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [index('uploads_org_idx').on(t.orgId), index('uploads_status_idx').on(t.status)],
);

export const releases = sqliteTable(
	'releases',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		sha256: text('sha256').notNull(),
		objectKey: text('object_key').notNull(),
		storage: text('storage', { enum: ['local', 'r2'] }).notNull(),
		sizeBytes: integer('size_bytes').notNull(),
		fileCount: integer('file_count').notNull(),
		/** JSON array of `{ path, size, sha256 }`. */
		manifestJson: text('manifest_json').notNull(),
		precompressed: integer('precompressed', { mode: 'boolean' }).notNull().default(false),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('releases_org_sha_idx').on(t.orgId, t.sha256),
		index('releases_org_idx').on(t.orgId),
		index('releases_object_key_idx').on(t.objectKey),
	],
);

export const configSnapshots = sqliteTable(
	'config_snapshots',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		hash: text('hash').notNull(),
		/** Parsed `yoal.json`, `_redirects` and `_headers`. */
		siteConfigJson: text('site_config_json').notNull(),
		/** Plain environment variables (readable). Secret references are separate. */
		envJson: text('env_json').notNull().default('{}'),
		/** JSON array of `{ name, secretId, version }`; values never live here. */
		secretRefsJson: text('secret_refs_json').notNull().default('[]'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [index('config_snapshots_created_idx').on(t.createdAt)],
);

export const deployments = sqliteTable(
	'deployments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		releaseId: text('release_id').notNull(),
		configSnapshotId: text('config_snapshot_id').notNull(),
		/** URL-safe 10-char id used in `<slug>--<shortId>`. */
		shortId: text('short_id').notNull(),
		/** Named environment this deployment belongs to (production is created per project). */
		environmentId: text('environment_id'),
		runtime: text('runtime', { enum: ['static', 'process', 'container'] })
			.notNull()
			.default('static'),
		/** Effective tier including `function` (D110); NULL on pre-0039 rows. */
		runtimeName: text('runtime_name', { enum: ['static', 'process', 'container', 'function', 'compose'] }),
		/** Runtime spec snapshot; rollback restores code and config (D17). */
		workloadJson: text('workload_json'),
		status: text('status', { enum: ['pending', 'active', 'inactive', 'failed', 'deleted'] })
			.notNull()
			.default('pending'),
		previewHost: text('preview_host').notNull(),
		pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
		message: text('message'),
		nodeId: text('node_id'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		activatedAt: integer('activated_at'),
		/** When this deployment last became production (promotion history; rollback target order). */
		promotedAt: integer('promoted_at'),
		/**
		 * Whose variable overrides this deployment was created with (D384): `production` (the base),
		 * `preview`, or a named environment's slug. NULL on older rows reads as the base.
		 */
		envScope: text('env_scope'),
		deletedAt: integer('deleted_at'),
	},
	(t) => [
		uniqueIndex('deployments_short_idx').on(t.shortId),
		index('deployments_status_idx').on(t.status),
		index('deployments_promoted_idx').on(t.projectId, t.promotedAt),
		index('deployments_deleted_idx').on(t.deletedAt),
		index('deployments_release_idx').on(t.releaseId),
		index('deployments_config_snapshot_idx').on(t.configSnapshotId),
		index('deployments_project_created_idx').on(t.projectId, desc(t.createdAt), desc(t.id)),
	],
);

/**
 * Deploy hooks (D383): `POST /api/hooks/deploy/<token>` queues a build (git projects) or a redeploy.
 * Only the token's sha256 is stored; it is shown once when minted or rotated.
 */
export const deployHooks = sqliteTable(
	'deploy_hooks',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		name: text('name').notNull(),
		/** Git projects: the ref a call builds when it passes no `?ref=`; NULL = the source's branch. */
		ref: text('ref'),
		tokenHash: text('token_hash').notNull(),
		/** Last four characters of the token, so the list can tell hooks apart. */
		tokenHint: text('token_hint').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		rotatedAt: integer('rotated_at'),
		lastUsedAt: integer('last_used_at'),
		revokedAt: integer('revoked_at'),
	},
	(t) => [uniqueIndex('deploy_hooks_token_idx').on(t.tokenHash), index('deploy_hooks_project_idx').on(t.projectId)],
);

export const shareLinks = sqliteTable(
	'share_links',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		/** Null means "whatever production points at". */
		deploymentId: text('deployment_id'),
		tokenHash: text('token_hash').notNull(),
		expiresAt: integer('expires_at'),
		maxVisitors: integer('max_visitors'),
		maxRedemptions: integer('max_redemptions'),
		sessionTtlSeconds: integer('session_ttl_seconds').notNull().default(3600),
		allowedEmailsJson: text('allowed_emails_json').notNull().default('[]'),
		note: text('note'),
		redemptions: integer('redemptions').notNull().default(0),
		revokedAt: integer('revoked_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('share_links_project_idx').on(t.projectId),
		uniqueIndex('share_links_token_idx').on(t.tokenHash),
		index('share_links_revoked_idx').on(t.revokedAt),
		index('share_links_revoked_active_idx').on(t.revokedAt).where(sql`${t.revokedAt} IS NOT NULL`),
	],
);

export const shareRedemptions = sqliteTable(
	'share_redemptions',
	{
		id: text('id').primaryKey(),
		shareLinkId: text('share_link_id').notNull(),
		visitorHash: text('visitor_hash').notNull(),
		email: text('email'),
		redeemedAt: integer('redeemed_at').notNull().$defaultFn(now),
		expiresAt: integer('expires_at').notNull(),
		revokedAt: integer('revoked_at'),
		/** The project's `site_session_epoch` when this session was minted; older epochs are signed out. */
		siteEpoch: integer('site_epoch').notNull().default(0),
	},
	(t) => [
		index('redemptions_link_idx').on(t.shareLinkId),
		index('share_redemptions_expires_idx').on(t.expiresAt),
		index('share_redemptions_revoked_expires_idx').on(t.expiresAt).where(sql`${t.revokedAt} IS NOT NULL`),
	],
);

export const domains = sqliteTable(
	'domains',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		hostname: text('hostname').notNull(),
		kind: text('kind', { enum: ['custom', 'apex'] }).notNull().default('custom'),
		status: text('status', { enum: ['pending', 'verified', 'active', 'failed'] })
			.notNull()
			.default('pending'),
		verificationToken: text('verification_token'),
		verifiedAt: integer('verified_at'),
		/** Reverse the `www` sibling to the apex (or vice versa); see DomainService. */
		redirectWww: integer('redirect_www', { mode: 'boolean' }).notNull().default(false),
		/** Cloudflare record id, when the connected account created it automatically. */
		cloudflareRecordId: text('cloudflare_record_id'),
		lastCheckedAt: integer('last_checked_at'),
		lastError: text('last_error'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('domains_host_idx').on(t.hostname), index('domains_project_idx').on(t.projectId)],
);

export const environments = sqliteTable(
	'environments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		name: text('name').notNull(),
		slug: text('slug').notNull(),
		isProduction: integer('is_production', { mode: 'boolean' }).notNull().default(false),
		/** Access mode for this environment's host; mirrors the project preview default. */
		access: text('access', { enum: ['public', 'password', 'platform'] })
			.notNull()
			.default('platform'),
		/** Yoal Access policy for this environment; present = effective mode `access` (I25). */
		accessPolicyId: text('access_policy_id'),
		/**
		 * Hashed password (scrypt) when `access` is `password`. Never returned by the API. Unused for
		 * the production environment, which follows the project's production password.
		 */
		passwordHash: text('password_hash'),
		/** Deployment served at `<slug>--<env>.<contentDomain>`; production uses the project pointer. */
		deploymentId: text('deployment_id'),
		/** Variable overrides for this environment (D384, `envOverridesSchema`); NULL = inherit the base. */
		envOverridesJson: text('env_overrides_json'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('environments_project_slug_idx').on(t.projectId, t.slug),
		index('environments_project_idx').on(t.projectId),
	],
);

/**
 * The current runtime spec for an app project. One row per project; the spec is snapshotted onto
 * each deployment so rollback restores the runtime config too (D17).
 */
export const workloads = sqliteTable(
	'workloads',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		deploymentId: text('deployment_id').notNull(),
		nodeId: text('node_id'),
		runtime: text('runtime', { enum: ['process', 'container'] }).notNull(),
		/** Effective tier including `function` (D110); NULL on pre-0039 rows. */
		runtimeName: text('runtime_name', { enum: ['static', 'process', 'container', 'function', 'compose'] }),
		status: text('status', { enum: ['pending', 'starting', 'running', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		/** Validated WorkloadSpec (no secret values). */
		specJson: text('spec_json').notNull(),
		memoryMb: integer('memory_mb').notNull(),
		cpus: integer('cpus').notNull().default(1),
		upstream: text('upstream'),
		message: text('message'),
		/** Bumped by a console restart (D127); folded into the activation version. */
		restartGeneration: integer('restart_generation').notNull().default(0),
		/** Set while a surge move is in flight: the old node still runs and serves its copy. */
		movingFromNodeId: text('moving_from_node_id'),
		movedAt: integer('moved_at'),
		/** Why the workload is on this node: deploy, drain, failover, rebalance or manual. */
		placementReason: text('placement_reason'),
		/** `rolling` while copies move to a new deployment one by one, `paused` when one failed. */
		rolloutStatus: text('rollout_status'),
		rolloutMessage: text('rollout_message'),
		rolloutStartedAt: integer('rollout_started_at'),
		/** The deployment the rollout started from, so a failed one can be put back. */
		rolloutFromDeploymentId: text('rollout_from_deployment_id'),
		/** A single-copy app deploying through a temporary second copy on another node. */
		rolloutSurge: integer('rollout_surge', { mode: 'boolean' }).notNull().default(false),
		/** The current rollout is itself an automatic rollback; a second failure pauses. */
		rolloutAuto: integer('rollout_auto', { mode: 'boolean' }).notNull().default(false),
		/** What the last automatic rollback undid and why; shown until the next deploy. */
		rollbackNote: text('rollback_note'),
		rollbackAt: integer('rollback_at'),
		/**
		 * The project's own last deploy, attach or `ha migrate attachments` ran with the endpoint
		 * gateway on every copy's node (0133): only then does it get same-node, pooled and read
		 * endpoints (HA-PLAN §9, H24).
		 */
		endpointsGateway: integer('endpoints_gateway', { mode: 'boolean' }).notNull().default(false),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('workloads_project_idx').on(t.projectId),
		index('workloads_node_idx').on(t.nodeId),
		index('workloads_status_idx').on(t.status),
	],
);

/**
 * Managed databases (docs/DATABASES.md, D55). `owner_secret` / `monitor_secret` hold
 * `nonce.ciphertext` sealed with the org data key; they are never returned by list/get.
 */
export const databases = sqliteTable(
	'databases',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		// Mirrors `databaseEngines` in @yoal/contracts. Stored in `engine_name` (0028): the original
		// `engine` column has a Postgres-only CHECK and is left at its default.
		engine: text('engine_name', { enum: ['postgres', 'mysql', 'mariadb', 'mongodb', 'valkey', 'redis', 'clickhouse'] })
			.notNull()
			.default('postgres'),
		version: text('version').notNull(),
		/** Image variant chosen at create (D126); mirrors `databaseVariants` in @yoal/contracts. */
		variant: text('variant', { enum: ['standard', 'postgis', 'pg_cron'] }).notNull().default('standard'),
		nodeId: text('node_id').notNull(),
		hostPort: integer('host_port').notNull(),
		memoryMb: integer('memory_mb').notNull(),
		cpus: real('cpus').notNull().default(1),
		storageMb: integer('storage_mb').notNull().default(10_240),
		/** Disk holding the data dir; null is the system disk (docs/STORAGE.md, D169). */
		diskId: text('volume_id'),
		/** PgBouncer sidecar (docs/DATABASES.md §11); null port when disabled. */
		poolerEnabled: integer('pooler_enabled', { mode: 'boolean' }).notNull().default(false),
		poolerPort: integer('pooler_port'),
		/** Bumped by an explicit restart so the agent re-applies the unit without a config change. */
		restartGeneration: integer('restart_generation').notNull().default(0),
		/** Counts replica promotions (C7, 0069); replicas follow the generation they were created under. */
		primaryGeneration: integer('primary_generation').notNull().default(0),
		/** Durability policy (HA-PLAN H23): async today; sync is opt-in and lane B renders it. */
		durability: text('durability', { enum: ['async', 'sync'] }).notNull().default('async'),
		/** `on_sync_loss: downgrade` waits this long before switching to async. */
		syncTimeoutSeconds: integer('sync_timeout_seconds').notNull().default(30),
		onSyncLoss: text('on_sync_loss', { enum: ['downgrade', 'block'] }).notNull().default('downgrade'),
		/** The node the lease currently names as synchronous (display cache; the lease is authority). */
		syncReplicaNodeId: text('sync_replica_node_id'),
		/** The lease's transition flag (0128): `changing` makes the database non-promotable. */
		syncState: text('sync_state', { enum: ['steady', 'changing'] }).notNull().default('steady'),
		/** What is in force, which is `async` after an on-sync-loss downgrade (0128). */
		durabilityEffective: text('durability_effective', { enum: ['async', 'sync'] }).notNull().default('async'),
		syncSetAt: integer('sync_set_at'),
		/** When the open change started, so a stuck one can time out (0128). */
		syncChangeStartedAt: integer('sync_change_started_at'),
		/** The member a failed switch falls back to (0128). */
		syncPreviousNodeId: text('sync_previous_node_id'),
		/** First observed loss of the synchronous standby, for the downgrade timer (0128). */
		syncLostAt: integer('sync_lost_at'),
		/** Counts sync-set openings, so a re-open to the same target has a new task version (0128). */
		syncAttempt: integer('sync_attempt').notNull().default(0),
		/** The phase the primary's node last reported for the open change (0128). */
		syncPhase: text('sync_phase', { enum: ['opening', 'switching', 'waiting-barrier', 'closing', 'rearming'] }),
		/** The barrier LSN the node wrote, for an honest transition report (0128). */
		syncBarrierLsn: text('sync_barrier_lsn'),
		/** The lease ETag/expiry the control plane last read, handed to the primary's node as its token (0128). */
		syncLeaseEtag: text('sync_lease_etag'),
		syncLeaseExpiresAt: integer('sync_lease_expires_at'),
		/** W11 automatic failover policy: `manual` until an operator arms it (0129). */
		failoverMode: text('failover_mode', { enum: ['manual', 'auto'] }).notNull().default('manual'),
		/** Async only: the operator accepted possible commit loss on an automatic promotion (0129). */
		acceptDataLoss: integer('accept_data_loss', { mode: 'boolean' }).notNull().default(false),
		/** When an operator last armed automatic failover (0129). */
		autoArmedAt: integer('auto_armed_at'),
		/** Read cache for the latest PASSED drill; the drills table is the authority (0129). */
		lastFailoverDrillAt: integer('last_failover_drill_at'),
		/** Eligibility evidence captured at arming, as JSON (0129). */
		failoverEvidenceJson: text('failover_evidence_json').notNull().default('{}'),
		/** The region holding an async standby replica that never auto-promotes (HA-PLAN H26, 0132). */
		standbyRegion: text('standby_region'),
		/** Set while a pooler-only restart is waiting for the node to acknowledge it. */
		poolerRestartRequestedAt: integer('pooler_restart_requested_at'),
		status: text('status', { enum: ['pending', 'starting', 'running', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		message: text('message'),
		ownerSecret: text('owner_secret').notNull(),
		monitorSecret: text('monitor_secret').notNull(),
		/** Latest sampled `pg_database_size`. */
		sizeBytes: integer('size_bytes'),
		/** Latest table snapshot (`DatabaseTableStat[]`). */
		statsJson: text('stats_json'),
		statsAt: integer('stats_at'),
		/** Requested allowlisted extensions (`DatabaseExtension[]`). */
		extensionsJson: text('extensions_json').notNull().default('[]'),
		/** Latest slow-query snapshot (`DatabaseSlowQuery[]`). */
		slowQueriesJson: text('slow_queries_json'),
		slowQueriesAt: integer('slow_queries_at'),
		/** Backup policy (docs/DATABASES.md §9). */
		backupEnabled: integer('backup_enabled', { mode: 'boolean' }).notNull().default(true),
		backupSchedule: text('backup_schedule').notNull().default('0 3 * * *'),
		backupRetentionDays: integer('backup_retention_days').notNull().default(7),
		nextBackupAt: integer('next_backup_at'),
		lastBackupAt: integer('last_backup_at'),
		lastBackupStatus: text('last_backup_status', { enum: ['pending', 'running', 'ok', 'failed'] }),
		lastBackupError: text('last_backup_error'),
		/** Where this database's dumps go (0144, D255); null follows the org/platform defaults. */
		backupTargetId: text('backup_target_id'),
		lastVerifiedAt: integer('last_verified_at'),
		/** Backup being restored into this database; cleared when the node reports success. */
		pendingRestoreId: text('pending_restore_id'),
		/** Scheduled backup verification (0157, D414): days between runs, 0 off. */
		verifyIntervalDays: integer('verify_interval_days').notNull().default(7),
		nextVerifyAt: integer('next_verify_at'),
		/** The scratch copy a running verification restored into, and the backup it restored. */
		verifyScratchId: text('verify_scratch_id'),
		verifyBackupId: text('verify_backup_id'),
		verifyStartedAt: integer('verify_started_at'),
		lastVerifyAt: integer('last_verify_at'),
		lastVerifyStatus: text('last_verify_status', { enum: ['ok', 'failed', 'skipped'] }),
		lastVerifyError: text('last_verify_error'),
		/** Set on a verification's scratch copy: the database it verifies. */
		verifySourceId: text('verify_source_id'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		deletedAt: integer('deleted_at'),
		purgeAt: integer('purge_at'),
		/** Set when the purge was handed to the node; the row goes once the node reports it (D59). */
		purgeRequestedAt: integer('purge_requested_at'),
		/**
		 * Operator-managed public connection URL, sealed with the org data key. Only returned by
		 * an audited reveal; every list/get view carries metadata only.
		 */
		publicUrlSealed: text('public_url_sealed'),
		publicUrlUpdatedAt: integer('public_url_updated_at'),
		publicUrlUpdatedBy: text('public_url_updated_by'),
		/** Read-only studio principal password (plan 22 track G), sealed with the org data key. */
		studioRoSecret: text('studio_ro_secret'),
		/** Bumped when the principal must be (re)applied on the node. */
		studioRoGeneration: integer('studio_ro_generation').notNull().default(0),
		/** The generation the node last confirmed; ready when it equals `studioRoGeneration`. */
		studioRoReadyGeneration: integer('studio_ro_ready_generation').notNull().default(0),
		/** Why the current generation failed on the node; never a credential. */
		studioRoError: text('studio_ro_error'),
	},
	(t) => [
		uniqueIndex('databases_org_name_idx').on(t.orgId, t.name),
		uniqueIndex('databases_node_port_idx').on(t.nodeId, t.hostPort),
		index('databases_node_idx').on(t.nodeId),
		index('databases_deleted_idx').on(t.deletedAt),
	],
);

export const databaseAttachments = sqliteTable(
	'database_attachments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		databaseId: text('database_id').notNull(),
		projectId: text('project_id').notNull(),
		envPrefix: text('env_prefix').notNull().default('DATABASE'),
		/** Credential row this attachment consumes; null on rows created before named credentials. */
		credentialId: text('credential_id'),
		/**
		 * `<P>_READ_*` through the stable read endpoint (H24): set by the project's own deploy, attach
		 * or `ha migrate attachments` under the gateway, never by a neighbour (0133).
		 */
		readEndpoint: integer('read_endpoint', { mode: 'boolean' }).notNull().default(false),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('database_attachments_pair_idx').on(t.databaseId, t.projectId),
		uniqueIndex('database_attachments_prefix_idx').on(t.projectId, t.envPrefix),
		index('database_attachments_project_idx').on(t.projectId),
	],
);

/**
 * Managed database backups (docs/DATABASES.md §8). The dump itself lives on the backup target
 * recorded in `targetId`/`locationJson`; this row is only the index/metadata. `sha256` is computed by the node while it
 * uploads, so a corrupt artifact is rejected before it is ever offered for restore.
 */
export const databaseBackups = sqliteTable(
	'database_backups',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		databaseId: text('database_id').notNull(),
		kind: text('kind', { enum: ['manual', 'scheduled'] }).notNull(),
		status: text('status', { enum: ['pending', 'running', 'ok', 'failed'] })
			.notNull()
			.default('pending'),
		objectKey: text('object_key').notNull(),
		sizeBytes: integer('size_bytes'),
		sha256: text('sha256'),
		pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
		error: text('error'),
		verifiedAt: integer('verified_at'),
		restoredDatabaseId: text('restored_database_id'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
		expiresAt: integer('expires_at'),
		/**
		 * Where the artifact was written (0053). Restore, retention and purge use this record, never
		 * the target that applies now. Null `targetId` is the platform object store; a null
		 * `locationJson` is a legacy row and falls back to the current resolution.
		 */
		targetId: text('target_id'),
		targetName: text('target_name'),
		locationJson: text('location_json'),
	},
	(t) => [
		index('database_backups_database_idx').on(t.databaseId, t.createdAt),
		index('database_backups_status_idx').on(t.status),
		index('database_backups_target_idx').on(t.targetId, t.status),
		index('database_backups_expires_idx').on(t.expiresAt),
	],
);

/**
 * Where platform and managed-data backups are written (plan 05, docs/BACKUPS.md). A null `orgId`
 * is the platform default; an org row overrides it. Credentials are sealed with the org data key
 * (the platform key for a platform row) and never selected by a view.
 */
export const backupTargets = sqliteTable(
	'backup_targets',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id'),
		name: text('name').notNull(),
		kind: text('kind', { enum: ['local', 's3'] }).notNull(),
		/** Local directory; null for S3 targets. */
		path: text('path'),
		endpoint: text('endpoint'),
		bucket: text('bucket'),
		region: text('region'),
		pathPrefix: text('path_prefix').notNull().default(''),
		forcePathStyle: integer('force_path_style', { mode: 'boolean' }).notNull().default(true),
		accessKeySealed: text('access_key_sealed'),
		secretSealed: text('secret_sealed'),
		writeOnly: integer('write_only', { mode: 'boolean' }).notNull().default(false),
		objectLock: integer('object_lock', { mode: 'boolean' }).notNull().default(false),
		status: text('status', { enum: ['pending', 'ok', 'failed'] }).notNull().default('pending'),
		lastCheckedAt: integer('last_checked_at'),
		lastError: text('last_error'),
		lastTestJson: text('last_test_json'),
		/**
		 * 0120 (HA-PLAN W3): which object store an `s3`-kind row is. NULL for `local`; existing rows
		 * were backfilled as `s3`. The API kinds `azure` and `gcs` are rows with `kind = 's3'`.
		 */
		storeKind: text('store_kind', { enum: ['s3', 'azure', 'gcs'] }),
		/** Credential-free options for `storeKind` (Azure account and container, emulator endpoint). */
		storeOptionsJson: text('store_options_json').notNull().default('{}'),
		/** Write-once retention in days; NULL means the bucket default (with `objectLock`) or none. */
		immutableRetentionDays: integer('immutable_retention_days'),
		/**
		 * 0150 (D291): the network share a `local`-kind row lives on. `path` is the share's mount point
		 * and `pathPrefix` the folder in it; the API calls this kind `share`.
		 */
		shareId: text('share_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('backup_targets_org_idx').on(t.orgId, t.createdAt),
		index('backup_targets_share_idx').on(t.shareId),
	],
);

/**
 * Credential rotation for a managed database (docs/DATABASES.md §4). The new password is sealed
 * here until the node reports that `ALTER ROLE` succeeded; only then does it replace the live
 * secret, so a failed rotation never locks an app out.
 */
export const databaseRotations = sqliteTable(
	'database_rotations',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		databaseId: text('database_id').notNull(),
		role: text('role', { enum: ['owner', 'monitor'] }).notNull(),
		status: text('status', { enum: ['pending', 'running', 'ok', 'failed'] })
			.notNull()
			.default('pending'),
		secretSealed: text('secret_sealed').notNull(),
		error: text('error'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [index('database_rotations_database_idx').on(t.databaseId, t.createdAt)],
);

/**
 * Named database credentials (plan 04b). Owner and monitor rows mirror the database's built-in
 * secrets; app/readonly/backup rows are provisioned by the node. `pending_secret_sealed` holds a
 * new password until the node confirms the role change, so a failed rotation never locks anyone out.
 */
export const databaseCredentials = sqliteTable(
	'database_credentials',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		databaseId: text('database_id').notNull(),
		role: text('role', { enum: ['owner', 'app', 'monitor', 'readonly', 'backup'] }).notNull(),
		username: text('username').notNull(),
		secretSealed: text('secret_sealed'),
		pendingSecretSealed: text('pending_secret_sealed'),
		purpose: text('purpose'),
		status: text('status', { enum: ['pending', 'ready', 'failed', 'revoking', 'revoked'] })
			.notNull()
			.default('ready'),
		lastUsedAt: integer('last_used_at'),
		expiresAt: integer('expires_at'),
		revokedAt: integer('revoked_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('database_credentials_database_idx').on(t.databaseId, t.role),
		uniqueIndex('database_credentials_username_idx').on(t.databaseId, t.username),
	],
);

/**
 * Managed object storage (docs/OBJECT-STORAGE.md, S1). `root_secret` and attachment
 * `secret_sealed` hold `nonce.ciphertext` sealed with the org data key; never returned by list/get.
 */
export const storageInstances = sqliteTable(
	'storage_instances',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		engine: text('engine', { enum: ['rustfs'] }).notNull().default('rustfs'),
		version: text('version').notNull(),
		nodeId: text('node_id').notNull(),
		hostPort: integer('host_port').notNull(),
		memoryMb: integer('memory_mb').notNull(),
		cpus: real('cpus').notNull().default(1),
		storageMb: integer('storage_mb').notNull().default(10_240),
		/** Disk holding the data dir; null is the system disk (docs/STORAGE.md, D169). */
		diskId: text('volume_id'),
		/** Bumped by an explicit restart; folded into the activation version (D82). */
		restartGeneration: integer('restart_generation').notNull().default(0),
		public: integer('public', { mode: 'boolean' }).notNull().default(false),
		/** `<name>--s3.<contentDomain>` while public (and while trashed, so restore gets it back). */
		publicHost: text('public_host'),
		status: text('status', { enum: ['pending', 'starting', 'running', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		message: text('message'),
		rootAccessKey: text('root_access_key').notNull(),
		rootSecret: text('root_secret').notNull(),
		/** Latest sampled totals across buckets. */
		usedBytes: integer('used_bytes'),
		objects: integer('objects'),
		statsAt: integer('stats_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		deletedAt: integer('deleted_at'),
		purgeAt: integer('purge_at'),
		/** Set when the purge was handed to the node; the row goes once the node reports it (S8). */
		purgeRequestedAt: integer('purge_requested_at'),
		/** Node still holding this instance's old data after a move (D97); purged, then cleared. */
		purgeNodeId: text('purge_node_id'),
		/** Staged root-key rotation (0059): activated with this pair until the node confirms it. */
		rootPendingAccessKey: text('root_pending_access_key'),
		rootPendingSecret: text('root_pending_secret'),
		rootRotationStartedAt: integer('root_rotation_started_at'),
		rootRotationError: text('root_rotation_error'),
		rootRotatedAt: integer('root_rotated_at'),
	},
	(t) => [
		uniqueIndex('storage_instances_org_name_idx').on(t.orgId, t.name),
		uniqueIndex('storage_instances_node_port_idx').on(t.nodeId, t.hostPort),
		uniqueIndex('storage_instances_public_host_idx').on(t.publicHost),
		index('storage_instances_deleted_idx').on(t.deletedAt),
		index('storage_instances_purge_node_idx').on(t.purgeNodeId),
	],
);

export const storageBuckets = sqliteTable(
	'storage_buckets',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		storageId: text('storage_id').notNull(),
		name: text('name').notNull(),
		access: text('access', { enum: ['private', 'public-read'] }).notNull().default('private'),
		/** Desired-state bucket configuration, converged by the node's agent. */
		versioning: integer('versioning', { mode: 'boolean' }).notNull().default(false),
		/** `BucketLifecycleRule[]`. */
		lifecycleJson: text('lifecycle_json').notNull().default('[]'),
		/** `BucketCorsRule[]`. */
		corsJson: text('cors_json').notNull().default('[]'),
		/** Hard byte cap; null means unlimited. */
		quotaBytes: integer('quota_bytes'),
		/** `BucketObjectLock`; create-only and irreversible. */
		objectLockJson: text('object_lock_json'),
		/** Bumped on every desired-state change; the agent echoes it in its report. */
		configVersion: integer('config_version').notNull().default(1),
		configStatus: text('config_status', { enum: ['pending', 'converged', 'error', 'unsupported'] })
			.notNull()
			.default('pending'),
		configMessage: text('config_message'),
		lastConvergedAt: integer('last_converged_at'),
		sizeBytes: integer('size_bytes'),
		objects: integer('objects'),
		statsAt: integer('stats_at'),
		/** Set by a bucket delete; the agent deletes it and the row goes on its report. */
		deleteRequestedAt: integer('delete_requested_at'),
		deleteForce: integer('delete_force', { mode: 'boolean' }).notNull().default(false),
		/** The agent found the bucket non-empty and left it; a forced delete clears this. */
		deleteBlocked: integer('delete_blocked', { mode: 'boolean' }).notNull().default(false),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('storage_buckets_name_idx').on(t.storageId, t.name)],
);

/** Share links for one object. Only a hash of the browser token is stored; never a key. */
export const storageShareLinks = sqliteTable(
	'storage_share_links',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		storageId: text('storage_id').notNull(),
		bucket: text('bucket').notNull(),
		key: text('key').notNull(),
		method: text('method', { enum: ['GET', 'PUT'] }).notNull().default('GET'),
		tokenHash: text('token_hash').notNull(),
		expiresAt: integer('expires_at').notNull(),
		maxDownloads: integer('max_downloads'),
		downloads: integer('downloads').notNull().default(0),
		revokedAt: integer('revoked_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('storage_share_links_token_idx').on(t.tokenHash),
		index('storage_share_links_storage_idx').on(t.storageId),
	],
);

/**
 * Managed queue brokers (docs/BROKERS.md, D111). One broker server per row, run as a tier-3
 * container on `nodeId`. `engine` is unconstrained (0048); the contracts registry validates it.
 */
export const brokers = sqliteTable(
	'brokers',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		// Mirrors `brokerEngines` in @yoal/contracts.
		engine: text('engine', { enum: ['nats'] }).notNull().default('nats'),
		version: text('version').notNull(),
		nodeId: text('node_id').notNull(),
		hostPort: integer('host_port').notNull(),
		memoryMb: integer('memory_mb').notNull(),
		cpus: real('cpus').notNull().default(0.5),
		/** Persistent message store cap (JetStream file store), in MB. */
		storageMb: integer('storage_mb').notNull().default(2_048),
		/** Disk holding the data dir; null is the system disk (docs/STORAGE.md, D169). */
		diskId: text('volume_id'),
		/** Bumped by an explicit restart; folded into the activation version. */
		restartGeneration: integer('restart_generation').notNull().default(0),
		status: text('status', { enum: ['pending', 'starting', 'running', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		message: text('message'),
		/** The single client user's password, sealed with the org data key. */
		ownerSecret: text('owner_secret').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		deletedAt: integer('deleted_at'),
		purgeAt: integer('purge_at'),
		/** Set when the purge was handed to the node; the row goes once the node reports it (D59). */
		purgeRequestedAt: integer('purge_requested_at'),
		/** Newest sample from the node (D123): JetStream file store in use and messages held. */
		storeBytes: integer('store_bytes'),
		messages: integer('messages'),
		/** Newest stream listing (`BrokerStreamStats[]` as JSON). */
		queueStats: text('queue_stats'),
		queueStatsTruncated: integer('queue_stats_truncated', { mode: 'boolean' }).notNull().default(false),
		statsAt: integer('stats_at'),
	},
	(t) => [
		uniqueIndex('brokers_org_name_idx').on(t.orgId, t.name),
		uniqueIndex('brokers_node_port_idx').on(t.nodeId, t.hostPort),
		index('brokers_deleted_idx').on(t.deletedAt),
	],
);

/** Per-stream backlog alerts (0157, D416). */
export const brokerBacklogAlerts = sqliteTable(
	'broker_backlog_alerts',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		brokerId: text('broker_id').notNull(),
		stream: text('stream').notNull(),
		threshold: integer('threshold').notNull(),
		forMinutes: integer('for_minutes').notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		breachSince: integer('breach_since'),
		firingSince: integer('firing_since'),
		lastValue: integer('last_value'),
		lastEvaluatedAt: integer('last_evaluated_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('broker_backlog_alerts_stream_idx').on(t.brokerId, t.stream)],
);

export const brokerAttachments = sqliteTable(
	'broker_attachments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		brokerId: text('broker_id').notNull(),
		projectId: text('project_id').notNull(),
		envPrefix: text('env_prefix').notNull().default('NATS'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('broker_attachments_pair_idx').on(t.brokerId, t.projectId),
		uniqueIndex('broker_attachments_prefix_idx').on(t.projectId, t.envPrefix),
		index('broker_attachments_project_idx').on(t.projectId),
	],
);

/** Broker runtime logs; the same shape as `service_log_events`, whose `kind` CHECK predates brokers. */
export const brokerLogEvents = sqliteTable(
	'broker_log_events',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		orgId: text('org_id').notNull(),
		brokerId: text('broker_id').notNull(),
		nodeId: text('node_id'),
		source: text('source', { enum: ['runtime', 'system'] }).notNull().default('runtime'),
		stream: text('stream', { enum: ['stdout', 'stderr', 'system'] }).notNull().default('stdout'),
		level: text('level', { enum: ['debug', 'info', 'warn', 'error'] }).notNull().default('info'),
		message: text('message').notNull(),
		/** Other fields of a structured line, a JSON object of strings (0176); NULL without any. */
		attributes: text('attributes'),
		ts: integer('ts').notNull(),
	},
	(t) => [
		index('broker_log_events_broker_seq_idx').on(t.brokerId, t.seq),
		index('broker_log_events_ts_idx').on(t.ts),
	],
);

export const storageAttachments = sqliteTable(
	'storage_attachments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		storageId: text('storage_id').notNull(),
		projectId: text('project_id').notNull(),
		envPrefix: text('env_prefix').notNull().default('S3'),
		/** `StorageGrant[]`. */
		grantsJson: text('grants_json').notNull(),
		accessKeyId: text('access_key_id').notNull(),
		secretSealed: text('secret_sealed').notNull(),
		/** Named key row this attachment consumes; null on rows created before named keys. */
		credentialId: text('credential_id'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('storage_attachments_pair_idx').on(t.storageId, t.projectId),
		uniqueIndex('storage_attachments_prefix_idx').on(t.projectId, t.envPrefix),
		uniqueIndex('storage_attachments_key_idx').on(t.accessKeyId),
		index('storage_attachments_project_idx').on(t.projectId),
	],
);

/**
 * Named storage keys (plan 04b): human/service access keys with bucket grants, independent of
 * project attachments. The agent's existing IAM reconciler consumes them as `objectStorage.users`;
 * secrets are sealed with the org key and only an interactive reveal returns them.
 */
export const storageKeys = sqliteTable(
	'storage_keys',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		storageId: text('storage_id').notNull(),
		name: text('name').notNull(),
		accessKeyId: text('access_key_id').notNull(),
		secretSealed: text('secret_sealed').notNull(),
		grantsJson: text('grants_json').notNull(),
		purpose: text('purpose'),
		lastUsedAt: integer('last_used_at'),
		expiresAt: integer('expires_at'),
		revokedAt: integer('revoked_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('storage_keys_name_idx').on(t.storageId, t.name),
		uniqueIndex('storage_keys_key_idx').on(t.accessKeyId),
	],
);

export const gitSources = sqliteTable(
	'git_sources',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		repoUrl: text('repo_url').notNull(),
		branch: text('branch').notNull().default('main'),
		rootDir: text('root_dir').notNull().default('.'),
		buildCommand: text('build_command').notNull(),
		outputDir: text('output_dir').notNull().default('dist'),
		/** Envelope-encrypted webhook secret; never returned by the API. */
		webhookSecret: text('webhook_secret'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('git_sources_project_idx').on(t.projectId)],
);

export const builds = sqliteTable(
	'builds',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		gitSourceId: text('git_source_id').notNull(),
		status: text('status', { enum: ['queued', 'building', 'succeeded', 'failed', 'cancelled'] })
			.notNull()
			.default('queued'),
		ref: text('ref').notNull(),
		commitSha: text('commit_sha'),
		commitMessage: text('commit_message'),
		releaseId: text('release_id'),
		deploymentId: text('deployment_id'),
		/** Node that claimed the job (the homelab Builder, D3). */
		nodeId: text('node_id'),
		promote: integer('promote', { mode: 'boolean' }).notNull().default(true),
		/** Truncated tail for list views; the full log is kept in `log`. */
		logTail: text('log_tail'),
		log: text('log'),
		error: text('error'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		claimedAt: integer('claimed_at'),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
		/** Set when the build deploys into a pull request preview (D400). */
		previewId: text('preview_id'),
	},
	(t) => [
		index('builds_status_idx').on(t.status),
		index('builds_created_idx').on(t.createdAt),
		index('builds_project_created_idx').on(t.projectId, desc(t.createdAt), desc(t.id)),
	],
);

/**
 * Ordered log drain (DESIGN §8). Builders and agents append small batches; the dashboard tails
 * `seq` over SSE. `seq` is the cursor, so a reconnect never depends on clock resolution.
 */
export const logEvents = sqliteTable(
	'log_events',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		deploymentId: text('deployment_id'),
		buildId: text('build_id'),
		nodeId: text('node_id'),
		source: text('source', { enum: ['runtime', 'build', 'system'] }).notNull(),
		stream: text('stream', { enum: ['stdout', 'stderr', 'system'] }).notNull(),
		level: text('level', { enum: ['debug', 'info', 'warn', 'error'] })
			.notNull()
			.default('info'),
		message: text('message').notNull(),
		/** Other fields of a structured line, a JSON object of strings (0176); NULL without any. */
		attributes: text('attributes'),
		ts: integer('ts').notNull(),
		/** Set for a job run's output (0061); NULL for app, build and system lines. */
		jobRunId: text('job_run_id'),
	},
	(t) => [
		index('log_events_project_seq_idx').on(t.projectId, t.seq),
		index('log_events_deployment_seq_idx').on(t.deploymentId, t.seq),
		index('log_events_build_seq_idx').on(t.buildId, t.seq),
		index('log_events_ts_idx').on(t.ts),
		index('log_events_job_run_seq_idx').on(t.jobRunId, t.seq),
	],
);

/**
 * Jobs (plan 09, 0061): a named command on a process/container project, optionally on a
 * five-field UTC cron. `nextRunAt` is the next fire; NULL without a schedule or while paused.
 */
export const jobs = sqliteTable(
	'jobs',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		name: text('name').notNull(),
		commandJson: text('command_json').notNull(),
		schedule: text('schedule'),
		timeoutSeconds: integer('timeout_seconds').notNull(),
		concurrency: text('concurrency', { enum: ['forbid', 'allow', 'replace'] }).notNull().default('forbid'),
		maxRetries: integer('max_retries').notNull().default(0),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		nextRunAt: integer('next_run_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('jobs_project_name_idx').on(t.projectId, t.name), index('jobs_due_idx').on(t.nextRunAt)],
);

/** One execution of a job, or a one-off command (`jobId` NULL). Leased by the project's node. */
export const jobRuns = sqliteTable(
	'job_runs',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		jobId: text('job_id'),
		jobName: text('job_name'),
		trigger: text('trigger', { enum: ['schedule', 'manual', 'retry', 'release'] }).notNull(),
		attempt: integer('attempt').notNull().default(1),
		retryOf: text('retry_of'),
		status: text('status', {
			enum: ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled', 'skipped'],
		})
			.notNull()
			.default('queued'),
		commandJson: text('command_json').notNull(),
		timeoutSeconds: integer('timeout_seconds').notNull(),
		nodeId: text('node_id'),
		workloadId: text('workload_id'),
		deploymentId: text('deployment_id'),
		exitCode: integer('exit_code'),
		error: text('error'),
		cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
		leasedUntil: integer('leased_until').notNull().default(0),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		runAt: integer('run_at').notNull(),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('job_runs_lease_idx').on(t.nodeId, t.status, t.runAt),
		index('job_runs_job_idx').on(t.jobId, t.createdAt),
		index('job_runs_project_idx').on(t.projectId, t.createdAt),
		index('job_runs_status_idx').on(t.status, t.runAt),
		index('job_runs_org_created_idx').on(t.orgId, t.createdAt),
	],
);

/** A cron schedule (docs/CRON.md, D282): an org-owned timetable that calls a typed target. */
export const cronSchedules = sqliteTable(
	'cron_schedules',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		description: text('description'),
		expression: text('expression').notNull(),
		timezone: text('timezone').notNull().default('UTC'),
		anchorAt: integer('anchor_at').notNull(),
		targetType: text('target_type').notNull(),
		targetJson: text('target_json').notNull(),
		headersSealed: text('headers_sealed'),
		signingSecretSealed: text('signing_secret_sealed'),
		timeoutSeconds: integer('timeout_seconds').notNull().default(30),
		maxRetries: integer('max_retries').notNull().default(0),
		retryOn: text('retry_on').notNull().default('transient'),
		concurrency: text('concurrency').notNull().default('forbid'),
		catchUp: text('catch_up').notNull().default('none'),
		pauseAfterFailures: integer('pause_after_failures'),
		storeResponse: integer('store_response', { mode: 'boolean' }).notNull().default(true),
		allowPrivateNetwork: integer('allow_private_network', { mode: 'boolean' }).notNull().default(false),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		nextRunAt: integer('next_run_at'),
		runAsJson: text('run_as_json').notNull(),
		consecutiveFailures: integer('consecutive_failures').notNull().default(0),
		pausedReason: text('paused_reason'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('cron_schedules_org_name_idx').on(t.orgId, t.name), index('cron_schedules_due_idx').on(t.enabled, t.nextRunAt)],
);

/** One call of a cron schedule (docs/CRON.md §2). */
export const cronRuns = sqliteTable(
	'cron_runs',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		scheduleId: text('schedule_id').notNull(),
		scheduleName: text('schedule_name').notNull(),
		trigger: text('trigger').notNull(),
		attempt: integer('attempt').notNull().default(1),
		retryOf: text('retry_of'),
		status: text('status').notNull(),
		scheduledFor: integer('scheduled_for').notNull(),
		runAt: integer('run_at').notNull(),
		leaseOwner: text('lease_owner'),
		leaseUntil: integer('lease_until').notNull().default(0),
		nodeTaskId: text('node_task_id'),
		jobRunId: text('job_run_id'),
		statusCode: integer('status_code'),
		resultJson: text('result_json'),
		error: text('error'),
		cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('cron_runs_due_idx').on(t.status, t.runAt),
		index('cron_runs_schedule_idx').on(t.scheduleId, t.createdAt),
		index('cron_runs_org_idx').on(t.orgId, t.createdAt),
		index('cron_runs_node_task_idx').on(t.nodeTaskId),
	],
);

/**
 * Release-command attempts (0119, HA-PLAN H25). The partial unique index on `release_id` over
 * `queued`, `running` and `succeeded` is the I16 run lease: one of those per release, ever.
 */
export const releaseCommandRuns = sqliteTable(
	'release_command_runs',
	{
		id: text('id').primaryKey(),
		releaseId: text('release_id').notNull(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		workloadId: text('workload_id').notNull(),
		attempt: integer('attempt').notNull().default(1),
		status: text('status', { enum: ['queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'] })
			.notNull()
			.default('queued'),
		commandJson: text('command_json').notNull(),
		timeoutSeconds: integer('timeout_seconds').notNull(),
		nodeId: text('node_id'),
		startBy: integer('start_by'),
		exitCode: integer('exit_code'),
		error: text('error'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('release_command_runs_node_idx').on(t.nodeId, t.status),
		index('release_command_runs_project_idx').on(t.projectId, t.createdAt),
	],
);

/** A deployment's canary soak and verdict (0119, HA-PLAN H25 "Canary"). */
export const deploymentCanaries = sqliteTable(
	'deployment_canaries',
	{
		deploymentId: text('deployment_id').primaryKey(),
		workloadId: text('workload_id').notNull(),
		state: text('state', { enum: ['soaking', 'passed', 'failed', 'skipped'] }).notNull().default('soaking'),
		canaryCopies: integer('canary_copies').notNull().default(1),
		soakSeconds: integer('soak_seconds').notNull(),
		copiesJson: text('copies_json').notNull().default('[]'),
		sampleJson: text('sample_json'),
		reason: text('reason'),
		startedAt: integer('started_at').notNull(),
		judgedAt: integer('judged_at'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('deployment_canaries_state_idx').on(t.state, t.startedAt)],
);

/**
 * Runtime logs for managed services (docs/OBJECT-STORAGE.md, docs/DATABASES.md). Separate from
 * `log_events` because a managed service is an org resource with no project/deployment.
 */
export const serviceLogEvents = sqliteTable(
	'service_log_events',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		orgId: text('org_id').notNull(),
		kind: text('kind', { enum: ['storage', 'database'] }).notNull(),
		serviceId: text('service_id').notNull(),
		nodeId: text('node_id'),
		source: text('source', { enum: ['runtime', 'system'] }).notNull().default('runtime'),
		stream: text('stream', { enum: ['stdout', 'stderr', 'system'] }).notNull().default('stdout'),
		level: text('level', { enum: ['debug', 'info', 'warn', 'error'] }).notNull().default('info'),
		message: text('message').notNull(),
		/** Other fields of a structured line, a JSON object of strings (0176); NULL without any. */
		attributes: text('attributes'),
		ts: integer('ts').notNull(),
	},
	(t) => [
		index('service_log_events_service_seq_idx').on(t.kind, t.serviceId, t.seq),
		index('service_log_events_ts_idx').on(t.ts),
	],
);

export const auditLog = sqliteTable(
	'audit_log',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id'),
		actorType: text('actor_type', { enum: ['user', 'apiKey', 'mcp', 'system', 'agent'] }).notNull(),
		actorId: text('actor_id'),
		clientId: text('client_id'),
		action: text('action').notNull(),
		resource: text('resource').notNull(),
		resourceId: text('resource_id'),
		argsJson: text('args_json'),
		result: text('result', { enum: ['ok', 'error'] }).notNull(),
		error: text('error'),
		ipHash: text('ip_hash'),
		/** Set on the per-item rows a mass operation writes (docs/OPERATIONS.md §7). */
		operationId: text('operation_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('audit_operation_idx').on(t.operationId),
		index('audit_created_idx').on(t.createdAt),
		index('audit_action_idx').on(t.action),
		index('audit_org_created_idx').on(t.orgId, desc(t.createdAt), desc(t.id)),
	],
);

/**
 * Mass actions and prune runs (docs/OPERATIONS.md §2). An operation is planned (verdict per item),
 * then applied item by item; item status is persisted as it runs so a restart resumes where it
 * stopped.
 */
export const operations = sqliteTable(
	'operations',
	{
		id: text('id').primaryKey(),
		/** Null for a platform-scope prune. */
		orgId: text('org_id'),
		kind: text('kind', { enum: ['bulk', 'prune'] }).notNull(),
		action: text('action').notNull(),
		status: text('status', {
			enum: ['queued', 'planning', 'planned', 'applying', 'succeeded', 'partial', 'failed', 'cancelled', 'expired'],
		})
			.notNull()
			.default('queued'),
		/** What to do after planning: stop for review, or apply straight away. */
		stage: text('stage', { enum: ['plan', 'apply'] }).notNull().default('plan'),
		paramsJson: text('params_json'),
		summaryJson: text('summary_json'),
		phase: text('phase'),
		total: integer('total').notNull().default(0),
		done: integer('done').notNull().default(0),
		failed: integer('failed').notNull().default(0),
		cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
		actorType: text('actor_type').notNull(),
		actorId: text('actor_id'),
		clientId: text('client_id'),
		/** The principal the run executes as (permissions are re-checked against it per item). */
		principalJson: text('principal_json').notNull(),
		idempotencyKey: text('idempotency_key'),
		heartbeatAt: integer('heartbeat_at'),
		planExpiresAt: integer('plan_expires_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('operations_org_idx').on(t.orgId, t.createdAt),
		index('operations_status_idx').on(t.status),
		uniqueIndex('operations_idempotency_idx').on(t.orgId, t.actorId, t.idempotencyKey),
	],
);

export const operationItems = sqliteTable(
	'operation_items',
	{
		operationId: text('operation_id').notNull(),
		seq: integer('seq').notNull(),
		category: text('category'),
		targetKind: text('target_kind').notNull(),
		targetId: text('target_id').notNull(),
		label: text('label'),
		verdict: text('verdict', { enum: ['ok', 'skip', 'blocked'] }).notNull(),
		reason: text('reason'),
		flagsJson: text('flags_json'),
		status: text('status', { enum: ['pending', 'succeeded', 'skipped', 'failed', 'cancelled'] })
			.notNull()
			.default('pending'),
		error: text('error'),
		bytes: integer('bytes'),
		/** Category-specific data the apply step needs (e.g. org id and object key). */
		dataJson: text('data_json'),
		updatedAt: integer('updated_at'),
	},
	(t) => [
		primaryKey({ columns: [t.operationId, t.seq] }),
		index('operation_items_status_idx').on(t.operationId, t.status),
	],
);

/**
 * Blueprint stacks an org has applied (plan 11, 0071). `managedJson` lists the resource keys the
 * stack created or adopted; only those can be pruned. The plan and its progress live in a
 * `blueprint.apply` operation.
 */
export const blueprints = sqliteTable(
	'blueprints',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		/** The last document that applied cleanly, normalised; null until one did. */
		documentJson: text('document_json'),
		documentHash: text('document_hash'),
		/** `string[]` of resource keys (`projects.shop-web`, `databases.shop-db`). */
		managedJson: text('managed_json').notNull().default('[]'),
		lastOperationId: text('last_operation_id'),
		lastStatus: text('last_status'),
		appliedPlanHash: text('applied_plan_hash'),
		appliedAt: integer('applied_at'),
		appliedBy: text('applied_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('blueprints_org_name_idx').on(t.orgId, t.name)],
);

export const orgQuotas = sqliteTable('org_quotas', {
	orgId: text('org_id').primaryKey(),
	/** -1 means unlimited (owner org). */
	projects: integer('projects').notNull().default(-1),
	storageBytes: integer('storage_bytes').notNull().default(-1),
	retainedDeployments: integer('retained_deployments').notNull().default(-1),
	maxUploadBytes: integer('max_upload_bytes').notNull().default(-1),
	/** Extended org quotas (plan 16, migration 0025). Null and -1 both mean unlimited. */
	databases: integer('databases').default(-1),
	databaseStorageBytes: integer('database_storage_bytes').default(-1),
	storageInstances: integer('storage_instances').default(-1),
	storageObjects: integer('storage_objects').default(-1),
	appVolumes: integer('app_volumes').default(-1),
	appVolumeBytes: integer('app_volume_bytes').default(-1),
	jobs: integer('jobs').default(-1),
	jobRunsPerDay: integer('job_runs_per_day').default(-1),
	buildsPerDay: integer('builds_per_day').default(-1),
	previews: integer('previews').default(-1),
	workloadMemoryMb: integer('workload_memory_mb').default(-1),
	egressBytes: integer('egress_bytes').default(-1),
	/** Platform registry bytes (0075). */
	registryBytes: integer('registry_bytes').default(-1),
	/** Cron schedules and runs per rolling day (0149, docs/CRON.md). */
	cronSchedules: integer('cron_schedules').default(-1),
	cronRunsPerDay: integer('cron_runs_per_day').default(-1),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/**
 * Per-project quota overrides (plan 16). Every column is nullable: null inherits the org quota,
 * so an override only has to name what differs. Timestamps are epoch milliseconds.
 */
export const projectQuotas = sqliteTable(
	'project_quotas',
	{
		projectId: text('project_id').primaryKey(),
		orgId: text('org_id').notNull(),
		projects: integer('projects'),
		storageBytes: integer('storage_bytes'),
		retainedDeployments: integer('retained_deployments'),
		maxUploadBytes: integer('max_upload_bytes'),
		databases: integer('databases'),
		databaseStorageBytes: integer('database_storage_bytes'),
		storageInstances: integer('storage_instances'),
		storageObjects: integer('storage_objects'),
		appVolumes: integer('app_volumes'),
		appVolumeBytes: integer('app_volume_bytes'),
		jobs: integer('jobs'),
		jobRunsPerDay: integer('job_runs_per_day'),
		buildsPerDay: integer('builds_per_day'),
		previews: integer('previews'),
		workloadMemoryMb: integer('workload_memory_mb'),
		egressBytes: integer('egress_bytes'),
		registryBytes: integer('registry_bytes'),
		cronSchedules: integer('cron_schedules'),
		cronRunsPerDay: integer('cron_runs_per_day'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('project_quotas_org_idx').on(t.orgId)],
);

/**
 * One usage snapshot per org/project and UTC day (plan 16). `project_id` is an empty string for
 * the org roll-up so the composite primary key works in SQLite (NULLs are distinct in a key).
 */
export const usageSnapshots = sqliteTable(
	'usage_snapshots',
	{
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull().default(''),
		day: text('day').notNull(),
		metricsJson: text('metrics_json').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.orgId, t.projectId, t.day] })],
);

export const orgKeys = sqliteTable('org_keys', {
	orgId: text('org_id').primaryKey(),
	/** Envelope-encrypted data key (base64), wrapped by the platform master key. */
	wrappedKey: text('wrapped_key').notNull(),
	createdAt: integer('created_at').notNull().$defaultFn(now),
});

export const secrets = sqliteTable(
	'secrets',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		name: text('name').notNull(),
		type: text('type', { enum: ['secret', 'env'] }).notNull().default('secret'),
		version: integer('version').notNull().default(1),
		/** Envelope-encrypted value; never selected by the read APIs. */
		ciphertext: text('ciphertext').notNull(),
		nonce: text('nonce').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		deletedAt: integer('deleted_at'),
	},
	(t) => [uniqueIndex('secrets_scope_name_idx').on(t.orgId, t.projectId, t.name, t.version)],
);

export const settings = sqliteTable('settings', {
	key: text('key').primaryKey(),
	value: text('value').notNull(),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/**
 * How often each dashboard page was opened, per UTC day, for the whole install (D527). `page` is a
 * `UsagePageKey`. No user, organisation or time of day on purpose.
 */
export const pageOpenings = sqliteTable(
	'page_openings',
	{
		/** `YYYY-MM-DD`, UTC. */
		day: text('day').notNull(),
		page: text('page').notNull(),
		opens: integer('opens').notNull().default(0),
	},
	(t) => [primaryKey({ columns: [t.day, t.page] })],
);

export const backupRuns = sqliteTable('backup_runs', {
	id: text('id').primaryKey(),
	kind: text('kind', { enum: ['backup', 'restore-drill'] }).notNull(),
	status: text('status', { enum: ['running', 'ok', 'failed'] }).notNull(),
	detail: text('detail'),
	startedAt: integer('started_at').notNull().$defaultFn(now),
	finishedAt: integer('finished_at'),
});

export const alertState = sqliteTable('alert_state', {
	key: text('key').primaryKey(),
	lastFiredAt: integer('last_fired_at'),
	lastValue: text('last_value'),
});

// ---------------------------------------------------------------------------
// Append-only migration blocks: new tables go below this line, in migration
// order, so rebases do not churn existing definitions.
// ---------------------------------------------------------------------------

/**
 * Generic durable scheduler (docs/SCHEDULER.md, F4). Feature code supplies the meaning of `kind`
 * and `key`; the service only stores, leases, retries and completes work. `kind + key` is unique
 * so enqueueing the same work twice is a no-op while it is queued or leased.
 */
export const scheduledTasks = sqliteTable(
	'scheduled_tasks',
	{
		id: text('id').primaryKey(),
		kind: text('kind').notNull(),
		key: text('key').notNull(),
		/** Epoch ms; claimable once `run_at <= now`. */
		runAt: integer('run_at').notNull(),
		leaseUntil: integer('lease_until'),
		attempts: integer('attempts').notNull().default(0),
		maxAttempts: integer('max_attempts').notNull().default(5),
		payloadJson: text('payload_json'),
		status: text('status', { enum: ['queued', 'leased', 'ok', 'failed', 'cancelled'] })
			.notNull()
			.default('queued'),
		resultJson: text('result_json'),
		lastError: text('last_error'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('scheduled_tasks_kind_key_idx').on(t.kind, t.key),
		index('scheduled_tasks_due_idx').on(t.status, t.runAt),
		index('scheduled_tasks_lease_idx').on(t.status, t.leaseUntil),
	],
);

/**
 * Point-in-time recovery state for one managed database (docs/PITR.md). The repository secrets are
 * deliberately absent: the node fetches them from the agent activation endpoint and the helper
 * writes a 0400 pgBackRest config. `repoJson` is safe to render in views.
 */
export const databasePitr = sqliteTable(
	'database_pitr',
	{
		databaseId: text('database_id').primaryKey(),
		orgId: text('org_id').notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
		stanza: text('stanza').notNull(),
		repoJson: text('repo_json').notNull(),
		status: text('status', { enum: ['pending', 'ok', 'failed', 'paused'] })
			.notNull()
			.default('pending'),
		archiveStatus: text('archive_status', { enum: ['ok', 'failing', 'unknown'] }),
		archiveAt: integer('archive_at'),
		lastBaseBackupAt: integer('last_base_backup_at'),
		lastBaseBackupType: text('last_base_backup_type', { enum: ['full', 'diff', 'incr'] }),
		nextFullAt: integer('next_full_at'),
		nextDiffAt: integer('next_diff_at'),
		lastRestoreTargetAt: integer('last_restore_target_at'),
		lastRestoreDatabaseId: text('last_restore_database_id'),
		verifiedAt: integer('verified_at'),
		error: text('error'),
		/** Recoverable window reported by the node's status task (0070); epoch ms. */
		recoverableFromAt: integer('recoverable_from_at'),
		recoverableToAt: integer('recoverable_to_at'),
		windowCheckedAt: integer('window_checked_at'),
		/** Target holding the pgBackRest repository (0144, D255); null is the yoal.env repository. */
		targetId: text('target_id'),
		targetName: text('target_name'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('database_pitr_status_idx').on(t.status)],
);

/** One base-backup, status or restore request handed to a database's node. */
export const databasePitrTasks = sqliteTable(
	'database_pitr_tasks',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		databaseId: text('database_id').notNull(),
		targetDatabaseId: text('target_database_id'),
		action: text('action', { enum: ['basebackup', 'restore', 'status'] }).notNull(),
		status: text('status', { enum: ['pending', 'running', 'ok', 'failed'] })
			.notNull()
			.default('pending'),
		baseBackupType: text('base_backup_type', { enum: ['full', 'diff', 'incr'] }),
		targetTime: integer('target_time'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
		error: text('error'),
	},
	(t) => [
		index('database_pitr_tasks_pending_idx').on(t.status, t.createdAt),
		index('database_pitr_tasks_database_idx').on(t.databaseId, t.createdAt),
	],
);

/**
 * GitHub runners registered through a JIT config (plan 21). Lets the control plane remove a
 * replica's previous registration when it mints the next one; no credential is stored.
 */
export const githubRunnerRegistrations = sqliteTable(
	'github_runner_registrations',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		workloadId: text('workload_id').notNull(),
		replica: integer('replica').notNull(),
		runnerId: integer('runner_id').notNull(),
		runnerName: text('runner_name').notNull(),
		/** `owner/repo` or `owner` (org scope) at registration time. */
		target: text('target').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('github_runner_registrations_workload_idx').on(t.workloadId, t.replica),
		index('github_runner_registrations_project_idx').on(t.projectId),
	],
);

/**
 * Installations of Yoal's GitHub App (docs/GITHUB.md, 0077). GitHub's installation id is the key;
 * `orgId` is the Yoal organisation it is linked to, null while unclaimed. No credential is stored:
 * installation tokens are minted on demand from the App key in `settings` (`github.app`).
 */
export const githubInstallations = sqliteTable(
	'github_installations',
	{
		installationId: integer('installation_id').primaryKey(),
		orgId: text('org_id'),
		accountLogin: text('account_login').notNull(),
		accountId: integer('account_id').notNull(),
		/** `User` or `Organization`. */
		accountType: text('account_type').notNull(),
		avatarUrl: text('avatar_url'),
		/** `all` or `selected`. */
		repositorySelection: text('repository_selection').notNull().default('selected'),
		permissionsJson: text('permissions_json').notNull().default('{}'),
		suspendedAt: integer('suspended_at'),
		linkedBy: text('linked_by'),
		linkedAt: integer('linked_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('github_installations_org_idx').on(t.orgId), index('github_installations_account_idx').on(t.accountLogin)],
);

/**
 * GitLab, Gitea and Forgejo connections (docs/FORGES.md, D173, 0094). One per (org, base URL);
 * tokens and the webhook secret are sealed with the org's data key.
 */
export const forgeConnections = sqliteTable(
	'forge_connections',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		kind: text('kind', { enum: ['gitlab', 'gitea', 'forgejo'] }).notNull(),
		name: text('name').notNull(),
		/** `https://gitlab.com`, `https://git.example.com/gitea` (no trailing slash). */
		baseUrl: text('base_url').notNull(),
		tokenSealed: text('token_sealed').notNull(),
		/** Optional read-only token build nodes may receive (D175). */
		cloneTokenSealed: text('clone_token_sealed'),
		webhookSecretSealed: text('webhook_secret_sealed').notNull(),
		accountLogin: text('account_login'),
		cloneLogin: text('clone_login'),
		/** Set when a platform admin connected an instance on a private address; otherwise private hosts are refused. */
		allowPrivateNetwork: integer('allow_private_network', { mode: 'boolean' }).notNull().default(false),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('forge_connections_org_base_idx').on(t.orgId, t.baseUrl)],
);

/** Hooks Yoal created on a forge (D174, 0094): per repository, or per group/organisation. */
export const forgeWebhooks = sqliteTable(
	'forge_webhooks',
	{
		id: text('id').primaryKey(),
		connectionId: text('connection_id').notNull(),
		orgId: text('org_id').notNull(),
		scope: text('scope', { enum: ['repository', 'namespace'] }).notNull(),
		/** Full name of the repository (as the forge spells it), or the namespace path. */
		path: text('path').notNull(),
		/** The forge's hook id; null when creating it failed (`error` says why). */
		hookId: text('hook_id'),
		error: text('error'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('forge_webhooks_path_idx').on(t.connectionId, t.scope, t.path), index('forge_webhooks_org_idx').on(t.orgId)],
);

/**
 * Native database studio sessions (plan 22, D96). One open row per (database, user); the token is
 * sealed with the org key and only opened for the session's own endpoint and the node activation.
 */
export const databaseStudioSessions = sqliteTable(
	'database_studio_sessions',
	{
		id: text('id').primaryKey(),
		databaseId: text('database_id').notNull(),
		orgId: text('org_id').notNull(),
		nodeId: text('node_id').notNull(),
		userId: text('user_id').notNull(),
		tokenSealed: text('token_sealed').notNull(),
		readOnly: integer('read_only', { mode: 'boolean' }).notNull().default(true),
		expiresAt: integer('expires_at').notNull(),
		idleMs: integer('idle_ms').notNull(),
		lastUsedAt: integer('last_used_at').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		closedAt: integer('closed_at'),
		/** `closed`, `mode-change`, `expired`, `idle` or `deleted`. */
		closeReason: text('close_reason'),
	},
	(t) => [
		index('database_studio_sessions_user_idx').on(t.databaseId, t.userId),
		index('database_studio_sessions_node_idx').on(t.nodeId),
	],
);

/** Saved studio queries per person and database (0157, D412). */
export const studioSavedQueries = sqliteTable(
	'studio_saved_queries',
	{
		id: text('id').primaryKey(),
		databaseId: text('database_id').notNull(),
		orgId: text('org_id').notNull(),
		userId: text('user_id').notNull(),
		name: text('name').notNull(),
		input: text('input').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('studio_saved_queries_name_idx').on(t.databaseId, t.userId, t.name)],
);

/**
 * A managed database moving to another node (D97). The database row is re-pointed at the target
 * once the final dump is in the ObjectStore; this row keeps the source placement for rollback and
 * names the node whose copy still has to be purged.
 */
export const databaseMoves = sqliteTable(
	'database_moves',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		databaseId: text('database_id').notNull(),
		sourceNodeId: text('source_node_id').notNull(),
		targetNodeId: text('target_node_id').notNull(),
		sourceHostPort: integer('source_host_port').notNull(),
		sourcePoolerPort: integer('source_pooler_port'),
		sourceDiskId: text('source_volume_id'),
		targetDiskId: text('target_volume_id'),
		/** `dump` (final backup of a running database), `latest-backup` or `empty` (for one that cannot run). */
		dataSource: text('data_source', { enum: ['dump', 'latest-backup', 'empty'] })
			.notNull()
			.default('dump'),
		phase: text('phase', { enum: ['quiescing', 'dumping', 'restoring', 'purging', 'done', 'failed'] })
			.notNull()
			.default('quiescing'),
		outcome: text('outcome', { enum: ['moved', 'rolled_back'] }),
		backupId: text('backup_id'),
		/** Attached projects stopped for the move and re-pointed at the target with it. */
		projectIdsJson: text('project_ids_json').notNull().default('[]'),
		backupWasEnabled: integer('backup_was_enabled', { mode: 'boolean' }).notNull().default(false),
		/** Desired-state version that stops the attached apps; the dump waits until the source applied it. */
		quiesceVersion: integer('quiesce_version').notNull().default(0),
		/** Node whose copy is purged in the `purging` phase: the source after a move, the target after a rollback. */
		purgeNodeId: text('purge_node_id'),
		error: text('error'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('database_moves_database_idx').on(t.databaseId, t.phase),
		index('database_moves_phase_idx').on(t.phase),
	],
);

// --- Email (docs/EMAIL.md, D114–D120, migration 0050) -----------------------------------------

/** Per-org sending state and limits (EMAIL.md §7.3). */
export const emailOrgs = sqliteTable('email_orgs', {
	orgId: text('org_id').primaryKey(),
	state: text('state', { enum: ['sandbox', 'active', 'paused'] }).notNull().default('sandbox'),
	perSecond: integer('per_second').notNull().default(1),
	perDay: integer('per_day').notNull().default(200),
	pausedReason: text('paused_reason'),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/** Sending/receiving identities; the DKIM private key is sealed with the org data key (D116). */
export const emailDomains = sqliteTable(
	'email_domains',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		sending: integer('sending', { mode: 'boolean' }).notNull().default(true),
		receiving: integer('receiving', { mode: 'boolean' }).notNull().default(false),
		status: text('status', { enum: ['pending', 'verified', 'failed'] }).notNull().default('pending'),
		dkimSelector: text('dkim_selector').notNull(),
		/** Base64 SPKI, as published in the DKIM TXT record. */
		dkimPublic: text('dkim_public').notNull(),
		dkimPrivateSealed: text('dkim_private_sealed').notNull(),
		/** EmailRecordCheck[] from the last check. */
		recordsJson: text('records_json').notNull().default('[]'),
		/** purpose → Cloudflare record id, for records Yoal created. */
		managedJson: text('managed_json').notNull().default('{}'),
		lastCheckedAt: integer('last_checked_at'),
		verifiedAt: integer('verified_at'),
		failingSince: integer('failing_since'),
		/** Staged DMARC ramp (0157, D418): index into `dmarcRampStages`, null off. */
		dmarcRampStage: integer('dmarc_ramp_stage'),
		dmarcRampStageAt: integer('dmarc_ramp_stage_at'),
		dmarcRampDays: integer('dmarc_ramp_days').notNull().default(7),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('email_domains_name_idx').on(t.name), index('email_domains_org_idx').on(t.orgId)],
);

/** Verified single addresses (sandbox recipients, forward targets). */
export const emailAddresses = sqliteTable(
	'email_addresses',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		address: text('address').notNull(),
		tokenHash: text('token_hash'),
		verifiedAt: integer('verified_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		/** When the last verification link went out; it expires a day later (migration 0066). */
		sentAt: integer('sent_at'),
		/** Verification mails sent for the current token. */
		sendCount: integer('send_count').notNull().default(0),
	},
	(t) => [uniqueIndex('email_addresses_org_address_idx').on(t.orgId, t.address)],
);

/** An org owner's request to leave the sandbox; a platform admin decides (EMAIL.md §7.3, migration 0066). */
export const emailAccessRequests = sqliteTable(
	'email_access_requests',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		status: text('status', { enum: ['pending', 'approved', 'denied'] }).notNull().default('pending'),
		useCase: text('use_case').notNull(),
		expectedDailyVolume: integer('expected_daily_volume').notNull(),
		website: text('website'),
		requestedBy: text('requested_by').notNull(),
		requesterEmail: text('requester_email'),
		decidedBy: text('decided_by'),
		decidedAt: integer('decided_at'),
		decisionNote: text('decision_note'),
		grantedPerDay: integer('granted_per_day'),
		grantedPerSecond: integer('granted_per_second'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('email_access_requests_org_idx').on(t.orgId, t.createdAt),
		index('email_access_requests_status_idx').on(t.status, t.createdAt),
	],
);

/** SMTP/API credentials; `envPrefix` marks a project attachment (EMAIL.md §5.4). */
export const emailCredentials = sqliteTable(
	'email_credentials',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		name: text('name').notNull(),
		username: text('username').notNull(),
		hash: text('hash').notNull(),
		secretSealed: text('secret_sealed').notNull(),
		allowedFromJson: text('allowed_from_json').notNull().default('[]'),
		envPrefix: text('env_prefix'),
		lastUsedAt: integer('last_used_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		revokedAt: integer('revoked_at'),
	},
	(t) => [uniqueIndex('email_credentials_username_idx').on(t.username), index('email_credentials_org_idx').on(t.orgId)],
);

/** REST and binding sends waiting for the mail node (D117). */
export const emailOutbox = sqliteTable(
	'email_outbox',
	{
		messageId: text('message_id').primaryKey(),
		orgId: text('org_id').notNull(),
		payloadJson: text('payload_json').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		claimedAt: integer('claimed_at'),
	},
	(t) => [index('email_outbox_created_idx').on(t.createdAt)],
);

/** The message log (D120). */
export const emailMessages = sqliteTable(
	'email_messages',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		source: text('source', { enum: ['api', 'smtp', 'binding'] }).notNull(),
		fromAddress: text('from_address').notNull(),
		subject: text('subject').notNull().default(''),
		tagsJson: text('tags_json').notNull().default('{}'),
		status: text('status').notNull().default('accepted'),
		idempotencyKey: text('idempotency_key'),
		/** Received mail passed on by a route (0178, D538): outside quotas and reputation. */
		forwarded: integer('forwarded', { mode: 'boolean' }).notNull().default(false),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('email_messages_org_created_idx').on(t.orgId, t.createdAt)],
);

export const emailRecipients = sqliteTable(
	'email_recipients',
	{
		messageId: text('message_id').notNull(),
		idx: integer('idx').notNull(),
		orgId: text('org_id').notNull(),
		address: text('address').notNull(),
		status: text('status').notNull().default('accepted'),
		bounceClass: text('bounce_class'),
		lastResponse: text('last_response'),
		hardBounced: integer('hard_bounced', { mode: 'boolean' }).notNull().default(false),
		complained: integer('complained', { mode: 'boolean' }).notNull().default(false),
		forwarded: integer('forwarded', { mode: 'boolean' }).notNull().default(false),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		primaryKey({ columns: [t.messageId, t.idx] }),
		index('email_recipients_org_created_idx').on(t.orgId, t.createdAt),
		index('email_recipients_address_idx').on(t.orgId, t.address),
		index('email_recipients_org_lower_address_idx').on(t.orgId, sql`lower(${t.address})`),
	],
);

/** Suppression lists (D119); `orgId = '*'` is the platform-wide list. */
export const emailSuppressions = sqliteTable(
	'email_suppressions',
	{
		orgId: text('org_id').notNull(),
		address: text('address').notNull(),
		reason: text('reason', { enum: ['bounce', 'complaint', 'manual', 'unsubscribe'] }).notNull(),
		messageId: text('message_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		expiresAt: integer('expires_at'),
	},
	(t) => [primaryKey({ columns: [t.orgId, t.address] })],
);

/** Receiving addresses (0178, D538): `localPart` is `*` for the domain's catch-all. */
export const emailRoutes = sqliteTable(
	'email_routes',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		domainId: text('domain_id').notNull(),
		localPart: text('local_part').notNull(),
		keep: integer('keep', { mode: 'boolean' }).notNull().default(true),
		/** string[] of forward targets; only confirmed ones (`email_addresses`) receive mail. */
		forwardJson: text('forward_json').notNull().default('[]'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		description: text('description').notNull().default(''),
		lastReceivedAt: integer('last_received_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('email_routes_domain_local_idx').on(t.domainId, t.localPart), index('email_routes_org_idx').on(t.orgId)],
);

/** Received messages (0178, D538); the sealed message is `objectKey` in the platform object store. */
export const emailInbound = sqliteTable(
	'email_inbound',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		domainId: text('domain_id').notNull(),
		routeId: text('route_id').notNull(),
		recipient: text('recipient').notNull(),
		envelopeFrom: text('envelope_from').notNull().default(''),
		fromAddress: text('from_address').notNull().default(''),
		fromName: text('from_name').notNull().default(''),
		subject: text('subject').notNull().default(''),
		snippet: text('snippet').notNull().default(''),
		sizeBytes: integer('size_bytes').notNull(),
		attachments: integer('attachments').notNull().default(0),
		spf: text('spf').notNull().default('none'),
		dkim: text('dkim').notNull().default('none'),
		dmarc: text('dmarc').notNull().default('none'),
		spam: integer('spam', { mode: 'boolean' }).notNull().default(false),
		/** The spam filter's score, and why the message is marked (0179, D539). */
		spamScore: real('spam_score'),
		spamReasonsJson: text('spam_reasons_json').notNull().default('[]'),
		forwardedJson: text('forwarded_json').notNull().default('[]'),
		objectKey: text('object_key'),
		readAt: integer('read_at'),
		receivedAt: integer('received_at').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('email_inbound_org_received_idx').on(t.orgId, t.receivedAt, t.id),
		index('email_inbound_domain_idx').on(t.domainId),
		index('email_inbound_created_idx').on(t.createdAt),
	],
);

/** Every table worth exporting, for tooling and tests. */
// --- Pipelines (docs/PIPELINES.md, migration 0071) --------------------------------------

const pipelineConclusion = ['success', 'failure', 'cancelled', 'skipped', 'timed_out'] as const;

/** A git repository whose `.yoal/workflows` run as pipelines (W3). Org-owned, name unique per org. */
export const pipelineRepositories = sqliteTable(
	'pipeline_repositories',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		cloneUrl: text('clone_url').notNull(),
		provider: text('provider', { enum: ['github', 'gitlab', 'gitea', 'forgejo', 'generic'] }).notNull().default('github'),
		defaultBranch: text('default_branch').notNull().default('main'),
		defaultImage: text('default_image'),
		/** Envelope-encrypted webhook secret; never returned by the API. */
		webhookSecret: text('webhook_secret'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		nextRunNumber: integer('next_run_number').notNull().default(1),
		/**
		 * `[{path, cron}]` from the default branch's workflows, refreshed whenever a push to it is
		 * resolved, so `schedule:` triggers need no clone every minute.
		 */
		schedulesJson: text('schedules_json').notNull().default('[]'),
		/** W14: `{trusted?, untrusted?}` weakest isolation tier allowed per trust level (0074). */
		minIsolationJson: text('min_isolation_json').notNull().default('{}'),
		/** Sealed GitHub token for commit statuses; never returned by the API (0074). */
		statusToken: text('status_token'),
		/** `service_accounts.id` this repository's trusted jobs act as (IAM.md §7.2, 0108). */
		serviceAccountId: text('service_account_id'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('pipeline_repositories_name_idx').on(t.orgId, t.name)],
);

/** An event waiting for a build node to read the workflow files at its commit. */
export const pipelineTriggers = sqliteTable(
	'pipeline_triggers',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		repositoryId: text('repository_id').notNull(),
		event: text('event', { enum: ['push', 'pull_request', 'workflow_dispatch', 'schedule', 'yoal_event'] }).notNull(),
		ref: text('ref').notNull(),
		sha: text('sha'),
		actor: text('actor'),
		trust: text('trust', { enum: ['trusted', 'untrusted'] }).notNull().default('trusted'),
		/** Event details: inputs, workflow path or inline text, PR number, base ref, changed files. */
		payloadJson: text('payload_json').notNull().default('{}'),
		status: text('status', { enum: ['queued', 'resolving', 'resolved', 'failed'] }).notNull().default('queued'),
		nodeId: text('node_id'),
		tokenHash: text('token_hash'),
		leaseExpiresAt: integer('lease_expires_at'),
		error: text('error'),
		runIdsJson: text('run_ids_json').notNull().default('[]'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('pipeline_triggers_status_idx').on(t.status, t.createdAt),
		index('pipeline_triggers_repo_idx').on(t.repositoryId, t.createdAt),
		uniqueIndex('pipeline_triggers_token_idx').on(t.tokenHash),
		index('pipeline_triggers_org_created_idx').on(t.orgId, t.createdAt),
	],
);

export const pipelineRuns = sqliteTable(
	'pipeline_runs',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		repositoryId: text('repository_id').notNull(),
		triggerId: text('trigger_id'),
		number: integer('number').notNull(),
		workflowPath: text('workflow_path').notNull(),
		workflowName: text('workflow_name').notNull(),
		/** The normalized workflow the run was planned from (frozen; re-runs reuse it). */
		workflowJson: text('workflow_json').notNull(),
		event: text('event').notNull(),
		ref: text('ref').notNull(),
		sha: text('sha').notNull(),
		title: text('title').notNull().default(''),
		actor: text('actor'),
		trust: text('trust', { enum: ['trusted', 'untrusted'] }).notNull().default('trusted'),
		inputsJson: text('inputs_json').notNull().default('{}'),
		status: text('status', { enum: ['queued', 'in_progress', 'completed'] }).notNull().default('queued'),
		conclusion: text('conclusion', { enum: pipelineConclusion }),
		attempt: integer('attempt').notNull().default(1),
		concurrencyGroup: text('concurrency_group'),
		cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
		/** Why the run failed before any job ran (invalid workflow, refused environment). */
		error: text('error'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		uniqueIndex('pipeline_runs_number_idx').on(t.repositoryId, t.number),
		index('pipeline_runs_status_idx').on(t.status),
		index('pipeline_runs_repo_created_idx').on(t.repositoryId, t.createdAt),
		index('pipeline_runs_org_created_idx').on(t.orgId, t.createdAt),
		index('pipeline_runs_concurrency_idx').on(t.repositoryId, t.concurrencyGroup),
	],
);

/** One job (one matrix combination) of a run; claimed by a node with a renewable lease (W4). */
export const pipelineJobs = sqliteTable(
	'pipeline_jobs',
	{
		id: text('id').primaryKey(),
		runId: text('run_id').notNull(),
		orgId: text('org_id').notNull(),
		repositoryId: text('repository_id').notNull(),
		key: text('key').notNull(),
		name: text('name').notNull(),
		matrixJson: text('matrix_json'),
		needsJson: text('needs_json').notNull().default('[]'),
		runsOnJson: text('runs_on_json').notNull().default('[]'),
		environment: text('environment'),
		status: text('status', { enum: ['pending', 'waiting', 'queued', 'in_progress', 'completed'] })
			.notNull()
			.default('pending'),
		conclusion: text('conclusion', { enum: pipelineConclusion }),
		nodeId: text('node_id'),
		/** sha256 of the job token; cleared when the job completes. */
		tokenHash: text('token_hash'),
		leaseExpiresAt: integer('lease_expires_at'),
		attempt: integer('attempt').notNull().default(1),
		outputsJson: text('outputs_json').notNull().default('{}'),
		/** The job spec with matrix-dependent fields resolved. */
		specJson: text('spec_json').notNull(),
		error: text('error'),
		cancelRequested: integer('cancel_requested', { mode: 'boolean' }).notNull().default(false),
		approvedBy: text('approved_by'),
		/** OCI runtime the job was claimed with (`runc`/`runsc`/`kata`), null for sandbox (0074). */
		runtime: text('runtime'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		queuedAt: integer('queued_at'),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('pipeline_jobs_run_idx').on(t.runId),
		index('pipeline_jobs_status_idx').on(t.status, t.queuedAt),
		uniqueIndex('pipeline_jobs_token_idx').on(t.tokenHash),
	],
);

export const pipelineSteps = sqliteTable(
	'pipeline_steps',
	{
		jobId: text('job_id').notNull(),
		idx: integer('idx').notNull(),
		name: text('name').notNull(),
		status: text('status', { enum: ['pending', 'in_progress', 'completed'] }).notNull().default('pending'),
		conclusion: text('conclusion', { enum: pipelineConclusion }),
		outputsJson: text('outputs_json').notNull().default('{}'),
		/** `$YOAL_STEP_SUMMARY` Markdown (0074). */
		summary: text('summary'),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [primaryKey({ columns: [t.jobId, t.idx] })],
);

/** Live job log lines (W13); pruned with the run's log retention. */
export const pipelineLogLines = sqliteTable(
	'pipeline_log_lines',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		jobId: text('job_id').notNull(),
		runId: text('run_id').notNull(),
		step: integer('step').notNull().default(-1),
		stream: text('stream', { enum: ['stdout', 'stderr', 'system'] }).notNull().default('stdout'),
		text: text('text').notNull(),
		ts: integer('ts').notNull(),
	},
	(t) => [index('pipeline_log_lines_job_idx').on(t.jobId, t.seq), index('pipeline_log_lines_ts_idx').on(t.ts)],
);

export const pipelineArtifacts = sqliteTable(
	'pipeline_artifacts',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		repositoryId: text('repository_id').notNull(),
		runId: text('run_id').notNull(),
		jobId: text('job_id'),
		name: text('name').notNull(),
		objectKey: text('object_key').notNull(),
		size: integer('size').notNull(),
		sha256: text('sha256').notNull(),
		status: text('status', { enum: ['pending', 'ready'] }).notNull().default('pending'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		expiresAt: integer('expires_at').notNull(),
	},
	(t) => [
		uniqueIndex('pipeline_artifacts_run_name_idx').on(t.runId, t.name),
		index('pipeline_artifacts_expires_idx').on(t.expiresAt),
	],
);

/** Dependency caches, scoped by trust and branch so a PR can never poison main's cache (W10). */
export const pipelineCaches = sqliteTable(
	'pipeline_caches',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		repositoryId: text('repository_id').notNull(),
		scope: text('scope').notNull(),
		key: text('key').notNull(),
		version: text('version').notNull(),
		objectKey: text('object_key').notNull(),
		size: integer('size').notNull(),
		status: text('status', { enum: ['pending', 'ready'] }).notNull().default('pending'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		lastUsedAt: integer('last_used_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('pipeline_caches_key_idx').on(t.repositoryId, t.scope, t.key, t.version),
		index('pipeline_caches_used_idx').on(t.lastUsedAt),
	],
);

/** Repository (`environment` = '') or environment secrets, sealed with the org key (W11, W12). */
export const pipelineSecrets = sqliteTable(
	'pipeline_secrets',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		repositoryId: text('repository_id').notNull(),
		environment: text('environment').notNull().default(''),
		name: text('name').notNull(),
		valueSealed: text('value_sealed').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('pipeline_secrets_name_idx').on(t.repositoryId, t.environment, t.name)],
);

/** Plain configuration values (`vars` context). */
export const pipelineVariables = sqliteTable(
	'pipeline_variables',
	{
		repositoryId: text('repository_id').notNull(),
		name: text('name').notNull(),
		value: text('value').notNull(),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.repositoryId, t.name] })],
);

export const pipelineEnvironments = sqliteTable(
	'pipeline_environments',
	{
		id: text('id').primaryKey(),
		repositoryId: text('repository_id').notNull(),
		name: text('name').notNull(),
		allowedRefsJson: text('allowed_refs_json').notNull().default('[]'),
		requireApproval: integer('require_approval', { mode: 'boolean' }).notNull().default(false),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('pipeline_environments_name_idx').on(t.repositoryId, t.name)],
);

/** Projects a repository's jobs may deploy to with `yoal/deploy` (§4.4). */
export const pipelineProjectLinks = sqliteTable(
	'pipeline_project_links',
	{
		repositoryId: text('repository_id').notNull(),
		projectId: text('project_id').notNull(),
		environment: text('environment'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		/** A Dockerfile import's implicit image workflow (0157, D392); null for an ordinary link. */
		imageBuildJson: text('image_build_json'),
	},
	(t) => [primaryKey({ columns: [t.repositoryId, t.projectId] })],
);

/** A two-step archive deploy from a job (upload, then finalize). */
export const pipelineDeploys = sqliteTable(
	'pipeline_deploys',
	{
		id: text('id').primaryKey(),
		jobId: text('job_id').notNull(),
		projectId: text('project_id').notNull(),
		objectKey: text('object_key'),
		promote: integer('promote', { mode: 'boolean' }).notNull().default(false),
		message: text('message'),
		status: text('status', { enum: ['pending', 'done', 'failed'] }).notNull().default('pending'),
		deploymentId: text('deployment_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [index('pipeline_deploys_job_idx').on(t.jobId)],
);

/** Managed Kubernetes clusters (docs/KUBERNETES.md, migration 0116). */
export const k8sClusters = sqliteTable(
	'k8s_clusters',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		/** A supported minor (`1.37`); mirrors `kubernetesVersions` in @yoal/contracts. */
		minor: text('minor').notNull(),
		/** The pinned k3s release the cluster runs (`v1.37.2+k3s1`). */
		release: text('release').notNull(),
		tier: text('tier', { enum: ['userns', 'trusted'] }).notNull().default('userns'),
		purpose: text('purpose', { enum: ['lab', 'production'] }).notNull().default('lab'),
		nodeId: text('node_id').notNull(),
		/** Disk holding the machines' data dirs; null is the system disk (D169). */
		diskId: text('volume_id'),
		memoryMb: integer('memory_mb').notNull(),
		cpus: real('cpus').notNull().default(1),
		agents: integer('agents').notNull().default(0),
		apiPort: integer('api_port').notNull(),
		ingressPort: integer('ingress_port').notNull(),
		apiAccess: text('api_access', { enum: ['public', 'private'] }).notNull().default('public'),
		/** JSON string array of CIDRs. */
		allowCidrs: text('allow_cidrs').notNull().default('[]'),
		windowHour: integer('window_hour').notNull().default(3),
		windowHours: integer('window_hours').notNull().default(2),
		autoPatch: integer('auto_patch', { mode: 'boolean' }).notNull().default(true),
		traefik: integer('traefik', { mode: 'boolean' }).notNull().default(true),
		status: text('status', { enum: ['pending', 'starting', 'running', 'degraded', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		message: text('message'),
		/** The k3s join token, sealed with the org data key. */
		tokenSecret: text('token_secret').notNull(),
		restartGeneration: integer('restart_generation').notNull().default(0),
		manifestsGeneration: integer('manifests_generation').notNull().default(0),
		nodesReady: integer('nodes_ready'),
		nodesTotal: integer('nodes_total'),
		/** JSON string array from the newest status sample. */
		deprecatedApis: text('deprecated_apis'),
		statsAt: integer('stats_at'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		deletedAt: integer('deleted_at'),
		purgeAt: integer('purge_at'),
		purgeRequestedAt: integer('purge_requested_at'),
		// K5/K6 (migration 0117).
		servers: integer('servers').notNull().default(1),
		datastore: text('datastore', { enum: ['sqlite', 'etcd'] }).notNull().default('sqlite'),
		backupHours: integer('backup_hours').notNull().default(24),
		backupRetentionDays: integer('backup_retention_days').notNull().default(7),
		nextBackupAt: integer('next_backup_at'),
		lastBackupAt: integer('last_backup_at'),
		lastBackupStatus: text('last_backup_status'),
		/** Where this cluster's snapshots go (0144, D255); null follows the org/platform defaults. */
		backupTargetId: text('backup_target_id'),
		previousRelease: text('previous_release'),
		upgradeStartedAt: integer('upgrade_started_at'),
		upgradeMessage: text('upgrade_message'),
		eosWarned: text('eos_warned'),
		shipper: integer('shipper', { mode: 'boolean' }).notNull().default(false),
		shipperTokenHash: text('shipper_token_hash'),
		shipperTokenSecret: text('shipper_token_secret'),
		logRetentionDays: integer('log_retention_days').notNull().default(7),
		restoreBackupId: text('restore_backup_id'),
		alertState: text('alert_state'),
	},
	(t) => [
		uniqueIndex('k8s_clusters_org_name_idx').on(t.orgId, t.name),
		uniqueIndex('k8s_clusters_node_api_port_idx').on(t.nodeId, t.apiPort),
		uniqueIndex('k8s_clusters_node_ingress_port_idx').on(t.nodeId, t.ingressPort),
		index('k8s_clusters_deleted_idx').on(t.deletedAt),
	],
);

export const k8sMachines = sqliteTable(
	'k8s_machines',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		clusterId: text('cluster_id').notNull(),
		role: text('role', { enum: ['server', 'agent'] }).notNull(),
		ordinal: integer('ordinal').notNull().default(0),
		nodeId: text('node_id').notNull(),
		status: text('status', { enum: ['pending', 'starting', 'running', 'degraded', 'failed', 'stopped'] })
			.notNull()
			.default('pending'),
		restarts: integer('restarts').notNull().default(0),
		removedAt: integer('removed_at'),
		purgeRequestedAt: integer('purge_requested_at'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		/** Routed overlay address for multi-node clusters (K6); null on a single-node cluster. */
		overlayIp: text('overlay_ip'),
		/** The release this machine runs; a rollout moves one machine at a time. Null = the cluster's. */
		release: text('release'),
		/** Loopback API port for a server on its own node (HA servers on other nodes). */
		apiPort: integer('api_port'),
	},
	(t) => [index('k8s_machines_cluster_idx').on(t.clusterId), index('k8s_machines_node_idx').on(t.nodeId)],
);

export const k8sRoutes = sqliteTable(
	'k8s_routes',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		clusterId: text('cluster_id').notNull(),
		host: text('host').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [uniqueIndex('k8s_routes_host_idx').on(t.host), index('k8s_routes_cluster_idx').on(t.clusterId)],
);

export const k8sAttachments = sqliteTable(
	'k8s_attachments',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		clusterId: text('cluster_id').notNull(),
		kind: text('kind', { enum: ['database', 'broker'] }).notNull(),
		targetId: text('target_id').notNull(),
		namespace: text('namespace').notNull(),
		secret: text('secret').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('k8s_attachments_secret_idx').on(t.clusterId, t.namespace, t.secret),
		index('k8s_attachments_target_idx').on(t.targetId),
	],
);

export const k8sAccessKeys = sqliteTable('k8s_access_keys', {
	id: text('id').primaryKey(),
	orgId: text('org_id').notNull(),
	clusterId: text('cluster_id').notNull(),
	name: text('name').notNull(),
	role: text('role', { enum: ['view', 'edit', 'admin'] }).notNull(),
	createdBy: text('created_by').notNull(),
	createdAt: integer('created_at').notNull().$defaultFn(now),
	expiresAt: integer('expires_at'),
	revokedAt: integer('revoked_at'),
});

export const k8sLogEvents = sqliteTable(
	'k8s_log_events',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		orgId: text('org_id').notNull(),
		clusterId: text('cluster_id').notNull(),
		machineId: text('machine_id'),
		nodeId: text('node_id'),
		source: text('source', { enum: ['runtime', 'system'] }).notNull().default('runtime'),
		stream: text('stream', { enum: ['stdout', 'stderr', 'system'] }).notNull().default('stdout'),
		level: text('level', { enum: ['debug', 'info', 'warn', 'error'] }).notNull().default('info'),
		message: text('message').notNull(),
		/** Other fields of a structured line, a JSON object of strings (0176); NULL without any. */
		attributes: text('attributes'),
		ts: integer('ts').notNull(),
	},
	(t) => [index('k8s_log_events_cluster_seq_idx').on(t.clusterId, t.seq), index('k8s_log_events_ts_idx').on(t.ts)],
);

export const k8sBackups = sqliteTable(
	'k8s_backups',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		clusterId: text('cluster_id').notNull(),
		clusterName: text('cluster_name').notNull(),
		kind: text('kind', { enum: ['scheduled', 'manual', 'pre-upgrade'] }).notNull().default('scheduled'),
		datastore: text('datastore', { enum: ['sqlite', 'etcd'] }).notNull().default('sqlite'),
		status: text('status', { enum: ['pending', 'running', 'ok', 'failed'] }).notNull().default('pending'),
		error: text('error'),
		objectKey: text('object_key').notNull(),
		targetId: text('target_id'),
		targetName: text('target_name'),
		locationJson: text('location_json'),
		sizeBytes: integer('size_bytes'),
		sha256: text('sha256'),
		minor: text('minor').notNull(),
		release: text('release').notNull(),
		tokenSecret: text('token_secret').notNull(),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
		expiresAt: integer('expires_at').notNull(),
	},
	(t) => [index('k8s_backups_cluster_idx').on(t.clusterId, t.createdAt), index('k8s_backups_status_idx').on(t.status)],
);

export const k8sPodLogs = sqliteTable(
	'k8s_pod_logs',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		orgId: text('org_id').notNull(),
		clusterId: text('cluster_id').notNull(),
		namespace: text('namespace').notNull(),
		pod: text('pod').notNull(),
		container: text('container').notNull(),
		stream: text('stream').notNull().default('stdout'),
		message: text('message').notNull(),
		ts: integer('ts').notNull(),
	},
	(t) => [index('k8s_pod_logs_cluster_seq_idx').on(t.clusterId, t.seq), index('k8s_pod_logs_ts_idx').on(t.ts)],
);

export const k8sTrustedOrgs = sqliteTable('k8s_trusted_orgs', {
	orgId: text('org_id').primaryKey(),
	grantedBy: text('granted_by').notNull(),
	grantedAt: integer('granted_at').notNull(),
});

export const schema = {
	nodeCa,
	nodeCaCertificates,
	releaseCommandRuns,
	deploymentCanaries,
	k8sClusters,
	k8sMachines,
	k8sRoutes,
	k8sAttachments,
	k8sAccessKeys,
	k8sLogEvents,
	k8sTrustedOrgs,
	k8sBackups,
	k8sPodLogs,
	nodes,
	nodeJoinTokens,
	projects,
	slugRedirects,
	uploadSessions,
	releases,
	configSnapshots,
	deployments,
	shareLinks,
	shareRedemptions,
	domains,
	environments,
	workloads,
	gitSources,
	builds,
	logEvents,
	jobs,
	jobRuns,
	auditLog,
	orgQuotas,
	projectQuotas,
	usageSnapshots,
	orgKeys,
	secrets,
	settings,
	backupRuns,
	alertState,
	databaseBackups,
	backupTargets,
	databasePitr,
	databasePitrTasks,
	scheduledTasks,
	githubRunnerRegistrations,
	githubInstallations,
	forgeConnections,
	forgeWebhooks,
	databaseStudioSessions,
	databaseMoves,
};

export { primaryKey };

/** Ingress certificates (HA-PLAN H20, Wave 2): one live row per host, key sealed at rest. */
export const ingressCertificates = sqliteTable(
	'ingress_certificates',
	{
		id: text('id').primaryKey(),
		host: text('host').notNull(),
		serial: text('serial').notNull(),
		fingerprint: text('fingerprint').notNull(),
		certPem: text('cert_pem').notNull(),
		keySealed: text('key_sealed').notNull(),
		source: text('source', { enum: ['acme', 'byo'] }).notNull().default('acme'),
		notAfter: integer('not_after').notNull(),
		renewedAt: integer('renewed_at'),
		revokedAt: integer('revoked_at'),
		/** Set when an ingress left the fleet (0124); the next sweep renews the host. */
		reissueRequestedAt: integer('reissue_requested_at'),
		createdAt: integer('created_at').notNull(),
	},
	(t) => [
		uniqueIndex('ingress_certificates_host_fingerprint_idx').on(t.host, t.fingerprint),
		index('ingress_certificates_host_idx').on(t.host, t.notAfter),
	],
);

/** The one ingress that holds an ACME challenge for a host (HA-PLAN H20). */
export const acmeLeases = sqliteTable(
	'acme_leases',
	{
		host: text('host').primaryKey(),
		nodeId: text('node_id').notNull(),
		token: text('token').notNull(),
		expiresAt: integer('expires_at').notNull(),
		createdAt: integer('created_at').notNull(),
	},
	(t) => [index('acme_leases_node_idx').on(t.nodeId)],
);

/** Per control node: the last role and lease it reported (HA-PLAN H21, Wave 3). */
export const controlState = sqliteTable(
	'control_state',
	{
		nodeId: text('node_id').primaryKey(),
		role: text('role').notNull().default('joining'),
		epoch: integer('epoch').notNull().default(0),
		holderNodeId: text('holder_node_id'),
		leaseExpiresAt: integer('lease_expires_at'),
		canPromote: integer('can_promote', { mode: 'boolean' }).notNull().default(false),
		replicationLagSeconds: integer('replication_lag_seconds'),
		updatedAt: integer('updated_at').notNull(),
		/** The host's running feature flags from its control report, as JSON (HA Wave 5, 0132). */
		featureFlagsJson: text('feature_flags_json'),
	},
	(t) => [index('control_state_role_idx').on(t.role, t.epoch)],
);

/** One failover drill: a real promotion on a disposable database (HA-PLAN W11 §12, Wave 4). */
export const databaseFailoverDrills = sqliteTable(
	'database_failover_drills',
	{
		id: text('id').primaryKey(),
		/** The database whose policy this drill proves. */
		databaseId: text('database_id').notNull(),
		/** The disposable copy promoted by the drill, when it is not `databaseId`. */
		drillDatabaseId: text('drill_database_id'),
		status: text('status', { enum: ['running', 'passed', 'failed'] }).notNull().default('running'),
		/** The durability in force for the drill; a `sync` drill must prove RPO 0. */
		durability: text('durability', { enum: ['async', 'sync'] }).notNull().default('async'),
		fromNodeId: text('from_node_id'),
		toNodeId: text('to_node_id'),
		generation: integer('generation').notNull().default(0),
		startedAt: integer('started_at').notNull(),
		finishedAt: integer('finished_at'),
		/** From the primary's last successful lease renew to the new primary accepting a write. */
		timeToWritableMs: integer('time_to_writable_ms'),
		/** Acknowledged commits lost; a `sync` drill must record 0 (I13). */
		lostCommits: integer('lost_commits'),
		arbiterTested: integer('arbiter_tested', { mode: 'boolean' }).notNull().default(false),
		arbiterTestedAt: integer('arbiter_tested_at'),
		evidenceJson: text('evidence_json').notNull().default('{}'),
		message: text('message'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('database_failover_drills_database_idx').on(t.databaseId, t.startedAt),
		index('database_failover_drills_status_idx').on(t.status, t.finishedAt),
	],
);

/** One node offline drill: a node taken off the control plane for a bounded time (D235). */
export const nodeDrills = sqliteTable(
	'node_drills',
	{
		id: text('id').primaryKey(),
		nodeId: text('node_id').notNull(),
		nodeName: text('node_name').notNull(),
		status: text('status', { enum: ['running', 'completed', 'cancelled', 'failed'] }).notNull().default('running'),
		/** Picked at random rather than named. */
		random: integer('random', { mode: 'boolean' }).notNull().default(false),
		durationSeconds: integer('duration_seconds').notNull(),
		startedAt: integer('started_at').notNull(),
		endsAt: integer('ends_at').notNull(),
		/** When the control plane marked the node offline during the drill. */
		offlineAt: integer('offline_at'),
		cancelledAt: integer('cancelled_at'),
		/** The first heartbeat after the drill ended or was cancelled. */
		restoredAt: integer('restored_at'),
		finishedAt: integer('finished_at'),
		observationsJson: text('observations_json'),
		message: text('message'),
		createdBy: text('created_by').notNull(),
	},
	(t) => [
		index('node_drills_status_idx').on(t.status, t.startedAt),
		index('node_drills_node_idx').on(t.nodeId, t.startedAt),
	],
);

/** W15 SLO objects per project (HA-PLAN W15, Wave 4 foundation). */
export const sloObjects = sqliteTable(
	'slo_objects',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		name: text('name').notNull(),
		description: text('description'),
		/** The signal the evaluator measures, e.g. `http_availability`; never a query string. */
		indicator: text('indicator').notNull(),
		/** Success ratio in (0,1); the error budget is `1 - target`. */
		target: real('target').notNull(),
		windowSeconds: integer('window_seconds').notNull(),
		/** Multi-window burn policy as JSON (`SloBurnAlert[]`). */
		burnAlertsJson: text('burn_alerts_json').notNull().default('[]'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('slo_objects_project_name_idx').on(t.projectId, t.name),
		index('slo_objects_org_idx').on(t.orgId),
	],
);

/** `yoal ha region promote` (HA-PLAN H26, W13; 0132). Stored only once confirmed. */
export const regionPromotions = sqliteTable(
	'region_promotions',
	{
		id: text('id').primaryKey(),
		toRegion: text('to_region').notNull(),
		fromRegion: text('from_region').notNull(),
		stage: text('stage', { enum: ['control-plane', 'databases', 'steering', 'completed', 'failed', 'cancelled'] })
			.notNull()
			.default('control-plane'),
		/** The hash of the plan the operator confirmed. */
		planHash: text('plan_hash').notNull(),
		/** The runner lease: one control plane at a time; another resumes only after it expires. */
		runnerId: text('runner_id'),
		leaseExpiresAt: integer('lease_expires_at'),
		attempt: integer('attempt').notNull().default(1),
		acceptDataLoss: integer('accept_data_loss', { mode: 'boolean' }).notNull(),
		/** Confirmed while the old region still held a valid lease (0136); every step honours it. */
		breakGlass: integer('break_glass', { mode: 'boolean' }).notNull().default(false),
		reason: text('reason').notNull(),
		confirmedBy: text('confirmed_by').notNull(),
		confirmedAt: integer('confirmed_at').notNull(),
		startedAt: integer('started_at').notNull(),
		/** Set by every terminal stage and only by one; at most one row has it null. */
		finishedAt: integer('finished_at'),
		error: text('error'),
	},
	(t) => [index('region_promotions_started_idx').on(t.startedAt)],
);

/** One step and resource of a region promotion, with its own fence (0132). */
export const regionPromotionSteps = sqliteTable(
	'region_promotion_steps',
	{
		promotionId: text('promotion_id').notNull(),
		position: integer('position').notNull(),
		step: text('step', { enum: ['control-plane', 'databases', 'steering'] }).notNull(),
		kind: text('kind', { enum: ['control-plane', 'database', 'steering'] }).notNull(),
		resourceId: text('resource_id').notNull(),
		name: text('name').notNull(),
		targetNodeId: text('target_node_id'),
		/** The control epoch (control and steering steps) or the database lease generation. */
		expectedGeneration: integer('expected_generation').notNull(),
		/** What the step wrote; strictly greater. Null until done, and always for steering. */
		fencedGeneration: integer('fenced_generation'),
		status: text('status', { enum: ['pending', 'running', 'done', 'skipped', 'failed'] }).notNull().default('pending'),
		lagBytes: integer('lag_bytes'),
		lagSeconds: real('lag_seconds'),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
		message: text('message'),
	},
	(t) => [
		primaryKey({ columns: [t.promotionId, t.position] }),
		uniqueIndex('region_promotion_steps_resource_idx').on(t.promotionId, t.kind, t.resourceId),
	],
);

/** A person's cloud shell in one org (D236, 0137): the node holding its home disk and its state. */
export const cloudShells = sqliteTable(
	'cloud_shells',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		userId: text('user_id').notNull(),
		nodeId: text('node_id'),
		status: text('status', { enum: ['stopped', 'starting', 'running', 'deleting'] }).notNull(),
		diskMb: integer('disk_mb').notNull(),
		accessKeyId: text('access_key_id'),
		accessKeySealed: text('access_key_sealed'),
		generation: integer('generation').notNull().default(0),
		startedAt: integer('started_at'),
		lastActiveAt: integer('last_active_at'),
		/** Why the last start failed (0138); cleared by the next start. */
		message: text('message'),
		/** What this run got, copied from the person's settings at start (0139); NULL = old defaults. */
		memoryMb: integer('memory_mb'),
		cpus: integer('cpus'),
		idleMinutes: integer('idle_minutes'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('cloud_shells_node_idx').on(t.nodeId)],
);

/** A person's cloud shell choices in one org (0139); they survive a reset of the shell. */
export const cloudShellSettings = sqliteTable(
	'cloud_shell_settings',
	{
		orgId: text('org_id').notNull(),
		userId: text('user_id').notNull(),
		/** The node for a new disk; NULL lets the control plane pick. */
		nodeId: text('node_id'),
		diskMb: integer('disk_mb').notNull(),
		memoryMb: integer('memory_mb').notNull(),
		cpus: integer('cpus').notNull(),
		idleMinutes: integer('idle_minutes').notNull(),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.orgId, t.userId] })],
);

/** Logs Explorer hot tail for new sources (0142, docs/LOGS.md §3). JSON text in attributes/resource. */
export const logRecords = sqliteTable(
	'log_records',
	{
		seq: integer('seq').primaryKey({ autoIncrement: true }),
		orgId: text('org_id').notNull(),
		scopeKind: text('scope_kind').notNull(),
		scopeId: text('scope_id').notNull(),
		stream: text('stream'),
		source: text('source').notNull(),
		channel: text('channel'),
		severityNumber: integer('severity_number').notNull().default(9),
		body: text('body').notNull(),
		attributes: text('attributes').notNull().default('{}'),
		resource: text('resource').notNull().default('{}'),
		traceId: text('trace_id'),
		spanId: text('span_id'),
		requestId: text('request_id'),
		projectId: text('project_id'),
		deploymentId: text('deployment_id'),
		nodeId: text('node_id'),
		ts: integer('ts').notNull(),
		observedTs: integer('observed_ts').notNull(),
	},
	(t) => [
		index('log_records_scope_seq_idx').on(t.scopeKind, t.scopeId, t.seq),
		index('log_records_ts_idx').on(t.ts),
		index('log_records_org_ts_idx').on(t.orgId, desc(t.ts), desc(t.seq)),
	],
);

/** ClickHouse indexer cursors (0142, LP2). */
export const logIndexCursors = sqliteTable('log_index_cursors', {
	sourceTable: text('source_table').primaryKey(),
	cursor: integer('cursor').notNull().default(0),
	indexedTs: integer('indexed_ts'),
	lastError: text('last_error'),
	updatedAt: integer('updated_at').notNull().$defaultFn(now),
});

/** Saved log queries (0142, §7.2). */
export const logSavedQueries = sqliteTable(
	'log_saved_queries',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		ownerId: text('owner_id').notNull(),
		name: text('name').notNull(),
		query: text('query').notNull(),
		scopes: text('scopes').notNull().default('[]'),
		range: text('range').notNull().default('{"relative":"1h"}'),
		columns: text('columns').notNull().default('[]'),
		visibility: text('visibility').notNull().default('personal'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('log_saved_queries_org_idx').on(t.orgId, t.visibility),
		index('log_saved_queries_owner_idx').on(t.ownerId),
	],
);

/** Exclusion, sampling, index-only and redaction rules (0142, §10.3–10.4). */
export const logRules = sqliteTable(
	'log_rules',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		name: text('name').notNull(),
		kind: text('kind').notNull(),
		query: text('query').notNull().default(''),
		pattern: text('pattern'),
		replacement: text('replacement'),
		sampleRate: real('sample_rate'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('log_rules_org_idx').on(t.orgId, t.enabled)],
);

/** Retention, quota and sampling settings per platform/org/project (0142, LP9). */
export const logSettings = sqliteTable(
	'log_settings',
	{
		scopeType: text('scope_type').notNull(),
		scopeId: text('scope_id').notNull(),
		settings: text('settings').notNull().default('{}'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		updatedBy: text('updated_by'),
	},
	(t) => [primaryKey({ columns: [t.scopeType, t.scopeId] })],
);

/** Lines dropped at ingest per scope per minute (0142, §10.2). */
export const logDropCounts = sqliteTable(
	'log_drop_counts',
	{
		orgId: text('org_id').notNull(),
		scopeKind: text('scope_kind').notNull(),
		scopeId: text('scope_id').notNull(),
		minute: integer('minute').notNull(),
		reason: text('reason').notNull(),
		lines: integer('lines').notNull().default(0),
		bytes: integer('bytes').notNull().default(0),
	},
	(t) => [
		primaryKey({ columns: [t.scopeKind, t.scopeId, t.minute, t.reason] }),
		index('log_drop_counts_org_minute_idx').on(t.orgId, t.minute),
	],
);

/** Lines and bytes admitted per scope per UTC day (0143, §10.2 budget and showback). */
export const logIngestDaily = sqliteTable(
	'log_ingest_daily',
	{
		orgId: text('org_id').notNull(),
		scopeKind: text('scope_kind').notNull(),
		scopeId: text('scope_id').notNull(),
		projectId: text('project_id'),
		day: integer('day').notNull(),
		lines: integer('lines').notNull().default(0),
		bytes: integer('bytes').notNull().default(0),
	},
	(t) => [
		primaryKey({ columns: [t.scopeKind, t.scopeId, t.day] }),
		index('log_ingest_daily_org_day_idx').on(t.orgId, t.day),
	],
);

/** Archived UTC days per org with their hourly Parquet files (0143, §10.1). */
export const logArchiveDays = sqliteTable(
	'log_archive_days',
	{
		orgId: text('org_id').notNull(),
		day: text('day').notNull(),
		files: text('files').notNull().default('[]'),
		rows: integer('rows').notNull().default(0),
		bytes: integer('bytes').notNull().default(0),
		exportedAt: integer('exported_at').notNull(),
	},
	(t) => [primaryKey({ columns: [t.orgId, t.day] })],
);

/**
 * Default backup target per service (0144, D255). A null `orgId` is the platform default; `service`
 * is `all` or one of `backupServices` (@yoal/contracts). Resolution: request → resource → org
 * service → org `all` → org oldest → platform service → platform `all` → platform oldest → platform
 * object store.
 */
export const backupTargetDefaults = sqliteTable(
	'backup_target_defaults',
	{
		orgId: text('org_id'),
		service: text('service').notNull(),
		targetId: text('target_id').notNull(),
		updatedBy: text('updated_by'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('backup_target_defaults_target_idx').on(t.targetId)],
);

/** AI model catalogue & org-registered models (0151, docs/AI.md §5.1). */
export const aiModels = sqliteTable(
	'ai_models',
	{
		id: text('id').primaryKey(),
		catalogueId: text('catalogue_id'),
		scope: text('scope').notNull(),
		orgId: text('org_id'),
		name: text('name').notNull(),
		tasksJson: text('tasks_json').notNull(),
		engine: text('engine').notNull(),
		sourceJson: text('source_json').notNull(),
		format: text('format').notNull(),
		bytes: integer('bytes').notNull().default(0),
		manifestHash: text('manifest_hash').notNull(),
		profileJson: text('profile_json').notNull(),
		optionsJson: text('options_json').notNull().default('{}'),
		licenceJson: text('licence_json').notNull(),
		taskManifestJson: text('task_manifest_json'),
		trustRemoteCode: integer('trust_remote_code', { mode: 'boolean' }).notNull().default(false),
		status: text('status').notNull().default('ready'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('ai_models_org_idx').on(t.orgId)],
);

/** Platform-managed AI model servers (0151, docs/AI.md §6.1). */
export const aiServers = sqliteTable(
	'ai_servers',
	{
		id: text('id').primaryKey(),
		scope: text('scope').notNull().default('dedicated'),
		orgId: text('org_id'),
		projectId: text('project_id'),
		name: text('name').notNull(),
		modelId: text('model_id').notNull(),
		engine: text('engine').notNull(),
		engineVersion: text('engine_version').notNull(),
		nodeId: text('node_id'),
		hostPort: integer('host_port'),
		memoryMb: integer('memory_mb').notNull(),
		cpus: real('cpus').notNull().default(2),
		deviceJson: text('device_json').notNull(),
		copies: integer('copies').notNull().default(1),
		idleJson: text('idle_json').notNull(),
		limitsJson: text('limits_json').notNull(),
		directJson: text('direct_json').notNull(),
		optionsJson: text('options_json').notNull().default('{}'),
		restartGeneration: integer('restart_generation').notNull().default(1),
		status: text('status').notNull().default('pending'),
		statusReason: text('status_reason'),
		deletedAt: integer('deleted_at'),
		purgeAt: integer('purge_at'),
		purgeRequestedAt: integer('purge_requested_at'),
		lastActiveAt: integer('last_active_at'),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('ai_servers_node_idx').on(t.nodeId),
		index('ai_servers_deleted_idx').on(t.deletedAt),
	],
);

/** Private direct-access attachments of an AI model server to a project (0151, docs/AI.md §8.1). */
export const aiServerAttachments = sqliteTable(
	'ai_server_attachments',
	{
		id: text('id').primaryKey(),
		serverId: text('server_id').notNull(),
		projectId: text('project_id').notNull(),
		envPrefix: text('env_prefix').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('ai_server_attachments_server_project_idx').on(t.serverId, t.projectId),
		uniqueIndex('ai_server_attachments_project_prefix_idx').on(t.projectId, t.envPrefix),
		index('ai_server_attachments_project_idx').on(t.projectId),
	],
);

/** Weight revisions currently cached on each node (0151, docs/AI.md §5.4). */
export const aiNodeModelCache = sqliteTable(
	'ai_node_model_cache',
	{
		nodeId: text('node_id').notNull(),
		manifestHash: text('manifest_hash').notNull(),
		bytes: integer('bytes').notNull().default(0),
		lastUsedAt: integer('last_used_at').notNull(),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		primaryKey({ columns: [t.nodeId, t.manifestHash] }),
		index('ai_node_model_cache_hash_idx').on(t.manifestHash),
	],
);

/** Per-key AI rate limits, model allowlist and token budgets attached to IAM `access_keys` (0152, N2). */
export const aiKeyLimits = sqliteTable(
	'ai_key_limits',
	{
		keyId: text('key_id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		modelsJson: text('models_json').notNull().default('["*"]'),
		rpm: integer('rpm').notNull().default(60),
		tpm: integer('tpm').notNull().default(100_000),
		maxConcurrency: integer('max_concurrency').notNull().default(10),
		dailyTokenBudget: integer('daily_token_budget'),
		monthlyTokenBudget: integer('monthly_token_budget'),
		dailyRequestBudget: integer('daily_request_budget'),
		maxRequestBytes: integer('max_request_bytes').notNull().default(20 * 1024 * 1024),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		index('ai_key_limits_org_idx').on(t.orgId),
		index('ai_key_limits_project_idx').on(t.projectId),
	],
);

/** Project-level AI gateway attachment (`YOAL_AI_URL`, `YOAL_AI_KEY`, optional `OPENAI_*`) (0152, N2). */
export const aiProjectAttachments = sqliteTable(
	'ai_project_attachments',
	{
		projectId: text('project_id').primaryKey(),
		orgId: text('org_id').notNull(),
		keyId: text('key_id').notNull(),
		keySealed: text('key_sealed').notNull(),
		injectOpenaiEnv: integer('inject_openai_env', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('ai_project_attachments_org_idx').on(t.orgId)],
);

/** Hourly AI inference usage ledger fed by `yoal-ai-gateway` (0152, AI16). */
export const aiUsageHourly = sqliteTable(
	'ai_usage_hourly',
	{
		hour: integer('hour').notNull(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull().default(''),
		keyId: text('key_id').notNull().default(''),
		route: text('route').notNull(),
		task: text('task').notNull(),
		requests: integer('requests').notNull().default(0),
		errors: integer('errors').notNull().default(0),
		cacheHits: integer('cache_hits').notNull().default(0),
		inputTokens: integer('input_tokens').notNull().default(0),
		outputTokens: integer('output_tokens').notNull().default(0),
		cachedTokens: integer('cached_tokens').notNull().default(0),
		images: integer('images').notNull().default(0),
		pages: integer('pages').notNull().default(0),
		audioSeconds: real('audio_seconds').notNull().default(0),
		latencyMsSum: real('latency_ms_sum').notNull().default(0),
		ttftMsSum: real('ttft_ms_sum').notNull().default(0),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		primaryKey({ columns: [t.hour, t.orgId, t.projectId, t.keyId, t.route, t.task] }),
		index('ai_usage_hourly_org_hour_idx').on(t.orgId, t.hour),
		index('ai_usage_hourly_key_hour_idx').on(t.keyId, t.hour),
	],
);

/** Each gateway's RPM/TPM counts per bucket for one fixed minute, shared across gateways (0157, D460). */
export const aiLimitWindows = sqliteTable(
	'ai_limit_windows',
	{
		windowStart: integer('window_start').notNull(),
		bucketId: text('bucket_id').notNull(),
		gatewayId: text('gateway_id').notNull(),
		requests: integer('requests').notNull().default(0),
		tokens: integer('tokens').notNull().default(0),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.windowStart, t.bucketId, t.gatewayId] })],
);

/** Budget notices already sent, one per key, budget, period and threshold (0157, D461). */
export const aiBudgetAlerts = sqliteTable(
	'ai_budget_alerts',
	{
		keyId: text('key_id').notNull(),
		budget: text('budget').notNull(),
		periodStart: integer('period_start').notNull(),
		threshold: integer('threshold').notNull(),
		sentAt: integer('sent_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.keyId, t.budget, t.periodStart, t.threshold] })],
);

/** Per-org enable/disable overrides for shared platform AI models (0152, AI29). */
export const aiSharedOrgSettings = sqliteTable(
	'ai_shared_org_settings',
	{
		serverId: text('server_id').notNull(),
		orgId: text('org_id').notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		updatedBy: text('updated_by'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [primaryKey({ columns: [t.serverId, t.orgId] })],
);

/** Org BYOK AI provider connections (`aipc_`, 0153, AI30). */
export const aiProviders = sqliteTable(
	'ai_providers',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		kind: text('kind', { enum: ['openai-compatible', 'anthropic'] }).notNull(),
		baseUrl: text('base_url').notNull(),
		/** Envelope-encrypted provider API key (never returned in API views or MCP). */
		apiKeySealed: text('api_key_sealed').notNull(),
		modelsJson: text('models_json').notNull().default('[]'),
		headersJson: text('headers_json').notNull().default('{}'),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('ai_providers_org_name_idx').on(t.orgId, t.name),
		index('ai_providers_org_idx').on(t.orgId),
	],
);

/** Org AI routing aliases with ordered targets and fallback rules (`aia_`, 0153, AI14). */
export const aiAliases = sqliteTable(
	'ai_aliases',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		targetsJson: text('targets_json').notNull().default('[]'),
		fallbackOnJson: text('fallback_on_json')
			.notNull()
			.default('["unavailable","overloaded","timeout","rate_limited"]'),
		timeoutMs: integer('timeout_ms'),
		cacheEnabled: integer('cache_enabled', { mode: 'boolean' }).notNull().default(false),
		cacheTtlSeconds: integer('cache_ttl_seconds').notNull().default(300),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('ai_aliases_org_name_idx').on(t.orgId, t.name),
		index('ai_aliases_org_idx').on(t.orgId),
	],
);

/** AI moderation, logging & request-size policies (`aip_`, 0154, AI17). */
export const aiPolicies = sqliteTable(
	'ai_policies',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		scope: text('scope', { enum: ['org', 'project', 'key'] }).notNull(),
		targetId: text('target_id'),
		moderationJson: text('moderation_json')
			.notNull()
			.default('{"input":"off","output":"off","model":"yoal/nsfw","threshold":0.7}'),
		logging: text('logging', { enum: ['off', 'metadata', 'full'] }).notNull().default('off'),
		maxRequestBytes: integer('max_request_bytes').notNull().default(20 * 1024 * 1024),
		maxImages: integer('max_images').notNull().default(10),
		maxPdfPages: integer('max_pdf_pages').notNull().default(50),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('ai_policies_org_scope_idx').on(t.orgId, t.scope, t.targetId)],
);

/** Async AI batch jobs (`/v1/jobs`, `aij_`, 0154, AI23). */
export const aiJobs = sqliteTable(
	'ai_jobs',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id'),
		task: text('task', { enum: ['moderate', 'read', 'detect', 'transcribe'] }).notNull(),
		model: text('model').notNull(),
		inputsJson: text('inputs_json').notNull(),
		optionsJson: text('options_json').notNull().default('{}'),
		outputPrefix: text('output_prefix'),
		status: text('status', { enum: ['queued', 'running', 'completed', 'failed', 'cancelled'] })
			.notNull()
			.default('queued'),
		totalItems: integer('total_items').notNull().default(0),
		completedItems: integer('completed_items').notNull().default(0),
		failedItems: integer('failed_items').notNull().default(0),
		resultsJsonl: text('results_jsonl'),
		error: text('error'),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		startedAt: integer('started_at'),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		index('ai_jobs_org_created_idx').on(t.orgId, t.createdAt),
		index('ai_jobs_status_idx').on(t.status, t.createdAt),
	],
);

/** Storage-event AI upload rules (`aiur_`, 0154, AI24). */
export const aiUploadRules = sqliteTable(
	'ai_upload_rules',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		name: text('name').notNull(),
		storageId: text('storage_id').notNull(),
		storageName: text('storage_name').notNull(),
		bucket: text('bucket').notNull(),
		prefix: text('prefix'),
		suffix: text('suffix'),
		action: text('action', { enum: ['moderate', 'read', 'detect'] }).notNull(),
		model: text('model').notNull(),
		writeSidecar: integer('write_sidecar', { mode: 'boolean' }).notNull().default(true),
		writeTags: integer('write_tags', { mode: 'boolean' }).notNull().default(true),
		quarantinePrefix: text('quarantine_prefix'),
		approvePrefix: text('approve_prefix'),
		threshold: real('threshold').notNull().default(0.7),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
		createdBy: text('created_by').notNull(),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [
		uniqueIndex('ai_upload_rules_org_name_idx').on(t.orgId, t.name),
		index('ai_upload_rules_storage_idx').on(t.storageId, t.bucket),
	],
);

/** Deduplicated storage-event AI execution log (`aiurn_`, 0154, AI24). */
export const aiUploadRuns = sqliteTable(
	'ai_upload_runs',
	{
		id: text('id').primaryKey(),
		ruleId: text('rule_id').notNull(),
		orgId: text('org_id').notNull(),
		bucket: text('bucket').notNull(),
		objectKey: text('object_key').notNull(),
		etag: text('etag').notNull(),
		status: text('status', { enum: ['queued', 'completed', 'failed'] }).notNull().default('queued'),
		flagged: integer('flagged', { mode: 'boolean' }),
		sidecarKey: text('sidecar_key'),
		movedToKey: text('moved_to_key'),
		resultJson: text('result_json'),
		error: text('error'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		finishedAt: integer('finished_at'),
	},
	(t) => [
		uniqueIndex('ai_upload_runs_dedupe_idx').on(t.ruleId, t.objectKey, t.etag),
		index('ai_upload_runs_org_idx').on(t.orgId, t.createdAt),
	],
);

/** "Preview pull requests" per project (D400). No row means off. */
export const previewSettings = sqliteTable(
	'preview_settings',
	{
		projectId: text('project_id').primaryKey(),
		orgId: text('org_id').notNull(),
		enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
		watchPathsJson: text('watch_paths_json').notNull().default('[]'),
		allowBots: integer('allow_bots', { mode: 'boolean' }).notNull().default(false),
		allowForks: integer('allow_forks', { mode: 'boolean' }).notNull().default(false),
		branchDatabases: integer('branch_databases', { mode: 'boolean' }).notNull().default(false),
		maxBranchDatabases: integer('max_branch_databases').notNull().default(3),
		idleStopSeconds: integer('idle_stop_seconds').notNull().default(900),
		updatedBy: text('updated_by'),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
	},
	(t) => [index('preview_settings_org_idx').on(t.orgId)],
);

/** One pull request (or merge request) a project previews (D400–D409). */
export const pullRequestPreviews = sqliteTable(
	'pull_request_previews',
	{
		id: text('id').primaryKey(),
		orgId: text('org_id').notNull(),
		projectId: text('project_id').notNull(),
		provider: text('provider', { enum: ['github', 'gitlab', 'gitea', 'forgejo'] }).notNull(),
		repoUrl: text('repo_url').notNull(),
		fullName: text('full_name'),
		number: integer('number').notNull(),
		title: text('title'),
		pullRequestUrl: text('pull_request_url'),
		headRef: text('head_ref'),
		baseRef: text('base_ref'),
		headSha: text('head_sha').notNull(),
		author: text('author'),
		trusted: integer('trusted', { mode: 'boolean' }).notNull().default(false),
		strategy: text('strategy', { enum: ['environment', 'app', 'unsupported'] }).notNull(),
		state: text('state', { enum: ['queued', 'building', 'ready', 'failed', 'skipped', 'refused', 'closed'] })
			.notNull()
			.default('queued'),
		message: text('message'),
		environmentId: text('environment_id'),
		previewProjectId: text('preview_project_id'),
		databaseIdsJson: text('database_ids_json').notNull().default('[]'),
		buildId: text('build_id'),
		deploymentId: text('deployment_id'),
		previewUrl: text('preview_url'),
		commentId: text('comment_id'),
		forgeDeploymentId: text('forge_deployment_id'),
		createdAt: integer('created_at').notNull().$defaultFn(now),
		updatedAt: integer('updated_at').notNull().$defaultFn(now),
		closedAt: integer('closed_at'),
	},
	(t) => [
		uniqueIndex('pull_request_previews_number_idx').on(t.projectId, t.number),
		index('pull_request_previews_org_idx').on(t.orgId, t.state),
		index('pull_request_previews_app_idx').on(t.previewProjectId),
	],
);
