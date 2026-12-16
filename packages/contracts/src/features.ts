/**
 * Runtime feature flags (docs/OPS.md §2.5).
 *
 * Every flag is read once from the environment as `YOAL_FEATURE_<NAME>` and resolved here. The
 * registry is the single source of truth: a flag that is not in it cannot be switched on.
 * Every flag defaults on and acts as a kill switch: set `YOAL_FEATURE_<NAME>=0` to turn a feature
 * off. Turning one off must be reversible without a migration. The exceptions are the opt-in flags
 * in `OPT_IN_FEATURES`, which default off because turning them on is the risky direction.
 */

export type FeatureArea =
	| 'agents'
	| 'automation'
	| 'backups'
	| 'databases'
	| 'email'
	| 'networking'
	| 'platform'
	| 'queues'
	| 'storage'
	| 'workloads';

export interface FeatureFlagDefinition {
	/** `YOAL_FEATURE_<name>`. */
	readonly name: string;
	readonly default: boolean;
	readonly area: FeatureArea;
	readonly description: string;
}

/** Prefix for the environment variable that controls a flag. */
export const FEATURE_ENV_PREFIX = 'YOAL_FEATURE_';

export const FEATURE_FLAGS = {
	FUNCTIONS: {
		name: 'FUNCTIONS',
		// Shipped: Functions is enabled by default (D110). Set YOAL_FEATURE_FUNCTIONS=0 to turn the
		// tier off without removing already-deployed functions.
		default: true,
		area: 'workloads',
		description:
			'Deploy Workers-compatible functions on the pinned workerd runtime (docs/FUNCTIONS.md).'
	},
	BROKERS: {
		name: 'BROKERS',
		// D111: managed queue brokers. Purely additive (nothing runs until someone creates a broker),
		// so it ships on; set YOAL_FEATURE_BROKERS=0 to hide the surfaces and refuse new brokers.
		default: true,
		area: 'queues',
		description: 'Create managed queue brokers (NATS with JetStream) and attach them to apps (docs/BROKERS.md).'
	},
	AI: {
		name: 'AI',
		// docs/AI.md: managed AI model servers, catalogue and gateway. Purely additive (no model runs
		// until enabled/created), so it ships on; set YOAL_FEATURE_AI=0 to hide surfaces and refuse creates.
		default: true,
		area: 'workloads',
		description: 'Run managed AI model servers (embeddings, OCR, moderation, speech, chat) and attach them to apps (docs/AI.md).'
	},
	KUBERNETES: {
		name: 'KUBERNETES',
		// docs/KUBERNETES.md: purely additive. Nothing runs until an operator installs the optional
		// node component and someone creates a cluster, so it ships on; 0 hides the surfaces.
		default: true,
		area: 'workloads',
		description: 'Create managed Kubernetes (k3s) clusters on nodes with the optional component (docs/KUBERNETES.md).'
	},
	PLATFORM_LOGS: {
		name: 'PLATFORM_LOGS',
		// docs/LOGS.md §5 (LP5): agents drain a fixed allow-list of Yoal's own units into the
		// `platform` log scope (platform admins only). A kill switch: 0 makes the control plane
		// discard platform batches and the agents back off to a slow probe.
		default: true,
		area: 'platform',
		description:
			"Ship journald output of Yoal's own services (agent, helper, control plane, Caddy, mail, ClickHouse, registry, builder) to the platform log scope, visible to platform admins only (docs/LOGS.md §5)."
	},
	EMAIL: {
		name: 'EMAIL',
		// docs/EMAIL.md: purely additive. Nothing listens on 25/587/465 until a platform admin picks a
		// mail node in Email → Mail server, so the flag ships on; 0 hides the surfaces and refuses sends.
		default: true,
		area: 'email',
		description: 'Send and receive email on verified domains through Yoal\'s own MTA (docs/EMAIL.md).'
	},
	BACKUPS_RESTORE: {
		name: 'BACKUPS_RESTORE',
		// Shipped: logical backups and restore-to-new are live. Default on preserves behaviour.
		default: true,
		area: 'backups',
		description: 'Create, restore and delete managed database backups from the dashboard and API.'
	},
	PITR: {
		name: 'PITR',
		default: true,
		area: 'backups',
		description: 'Point-in-time recovery for managed databases (WAL archiving and replay).'
	},
	OBJECT_BROWSER: {
		name: 'OBJECT_BROWSER',
		// Shipped: list/upload/download/delete/presign are live. Default on preserves behaviour.
		default: true,
		area: 'storage',
		description: 'Browse, upload, download and delete objects in managed storage buckets.'
	},
	POOLER: {
		name: 'POOLER',
		// Shipped: the per-database PgBouncer sidecar is live. Default on preserves behaviour.
		default: true,
		area: 'databases',
		description: 'Run a PgBouncer sidecar and publish the pooled connection port for a database.'
	},
	DB_STUDIO: {
		name: 'DB_STUDIO',
		// Plan 22 / D96: the native studio replaced the D60 console. Default on; kept as a kill switch.
		default: true,
		area: 'databases',
		description:
			'Open the native database studio (per-engine plugins in the on-demand yoal-studio process, D96). Set 0 to hide it.'
	},
	COMPOSE: {
		name: 'COMPOSE',
		// Level 4: a docker-compose file rendered as a private container group. Default on: it only
		// runs when a project is created with runtime "compose".
		default: true,
		area: 'workloads',
		description:
			'Deploy a docker-compose file as a private group of containers with per-service routing (docs/COMPOSE.md). Set 0 to refuse new compose stacks.'
	},
	CLOUD_SHELL: {
		name: 'CLOUD_SHELL',
		// D236: a per-person terminal on a node with the CLI signed in and a 1 GiB home disk.
		default: true,
		area: 'workloads',
		description:
			'Cloud shell: a browser terminal per person that runs in a small container on a node, with the yoal CLI signed in and a 1 GiB home disk (D236). Set 0 to hide it and stop every running shell; the disks stay.'
	},
	CONTAINER_CONSOLE: {
		name: 'CONTAINER_CONSOLE',
		// D127: inspect, read-only files and shells for project containers. A kill switch.
		default: true,
		area: 'workloads',
		description:
			'Container console for container projects: live stats and processes, a read-only file browser and an interactive shell (D127). Set 0 to hide it.'
	},
	DB_TLS: {
		name: 'DB_TLS',
		default: true,
		area: 'databases',
		description: 'Accept TLS connections to managed databases and publish sslmode=require URLs.'
	},
	DB_PUBLIC_ACCESS: {
		name: 'DB_PUBLIC_ACCESS',
		// D241: per-database opt-in, so on by default; off closes every public listener (kill switch).
		default: true,
		area: 'databases',
		description:
			'Public database access: a TLS proxy on ingress nodes, locked to listed CIDRs, for apps outside Yoal (docs/DATABASES.md §19, D241). Set 0 to refuse enabling and close every public listener.'
	},
	DB_PUBLIC_ANYWHERE: {
		name: 'DB_PUBLIC_ANYWHERE',
		// D241: admitting any address is an operator opt-in on top of DB_PUBLIC_ACCESS.
		default: false,
		area: 'databases',
		description:
			'Let database public access admit any address (0.0.0.0/0 and ::/0) when a person asks for it explicitly. TLS, the role allowlist and the auth-failure ban still apply.'
	},
	ORG_NETWORKS: {
		name: 'ORG_NETWORKS',
		default: true,
		area: 'networking',
		description: 'Private per-org networks that connect workloads and databases across nodes.'
	},
	MULTI_NODE_REPLICAS: {
		name: 'MULTI_NODE_REPLICAS',
		default: true,
		area: 'workloads',
		description: 'Spread HTTP workload replicas across nodes with a load-balanced route (CLUSTERING C4).'
	},
	WORKLOAD_MOVES: {
		name: 'WORKLOAD_MOVES',
		default: true,
		area: 'workloads',
		description: 'Move single-copy workloads between nodes on drain, failover and rebalance (CLUSTERING §3.10).'
	},
	SERVICE_ENDPOINTS: {
		name: 'SERVICE_ENDPOINTS',
		default: true,
		area: 'networking',
		description: 'Cross-node database attachments through loopback service endpoints (CLUSTERING C2).'
	},
	APP_VOLUMES: {
		name: 'APP_VOLUMES',
		default: true,
		area: 'workloads',
		description: 'Attach persistent application volumes to deployed workloads.'
	},
	JOBS: {
		name: 'JOBS',
		// Plan 09: jobs run only on nodes whose agent advertises `jobs`; turning it off stops the scheduler.
		default: true,
		area: 'automation',
		description: 'Scheduled one-off and cron jobs with concurrency and timeout limits.'
	},
	CRON: {
		name: 'CRON',
		// docs/CRON.md: off hides Cron, refuses writes and stops the dispatcher; schedules are kept.
		default: true,
		area: 'automation',
		description: 'Cron schedules that call URLs, database functions, queues, functions, apps and jobs.'
	},
	PREVIEW_DATA: {
		name: 'PREVIEW_DATA',
		default: true,
		area: 'automation',
		description: 'Clone database and bucket data into preview environments (can copy production data).'
	},
	AGENT_DATA_WRITE: {
		name: 'AGENT_DATA_WRITE',
		default: true,
		area: 'agents',
		description: 'Allow MCP/agent tools to mutate user data (writes, deletes) instead of read-only access.'
	},
	QUOTAS: {
		name: 'QUOTAS',
		default: true,
		area: 'platform',
		description: 'Enforce per-org project, storage and upload quotas. Set 0 to temporarily lift limits.'
	},
	UPGRADE_ROLLBACK: {
		name: 'UPGRADE_ROLLBACK',
		default: true,
		area: 'platform',
		description: 'Reserved for dashboard-triggered automatic rollback after /readyz fails; CLI rollback is the tested path.'
	},
	BLUEPRINTS: {
		name: 'BLUEPRINTS',
		default: true,
		area: 'automation',
		description: 'Plan and apply blueprint files (yoal.blueprint.yaml) that declare a stack, including pruning what they manage.'
	},
	MEDIA: {
		name: 'MEDIA',
		default: true,
		area: 'storage',
		description: 'Image and video uploads, transforms and delivery through the platform.'
	},
	DB_AUTO_PROMOTE: {
		name: 'DB_AUTO_PROMOTE',
		// C7/C8: lets the failover controller (with `failover.enabled`) promote a Postgres read
		// replica when its primary's node goes silent. Opt-in, not a kill switch: without database
		// self-fencing (HA-PLAN H22, CLUSTERING §9.3) a primary cut off from the control plane keeps
		// accepting writes from apps on its own node, so two primaries are possible. Even when set,
		// the handler is installed only while self-fencing is active
		// (`DatabaseReplicaService.installAutoPromotion`). Manual promotion needs no flag.
		default: false,
		area: 'databases',
		description: 'Let the failover controller promote a Postgres read replica automatically (CLUSTERING C8).'
	},
	ENDPOINTS_GATEWAY: {
		name: 'ENDPOINTS_GATEWAY',
		// HA Wave 1, W4. Opt-in, not a kill switch: `SERVICE_ENDPOINTS` (default on) keeps its
		// meaning, so a single-node install sees no change until this is set and every involved node
		// advertises `endpoints-gateway`.
		default: false,
		area: 'networking',
		description:
			'Every attachment goes through a loopback endpoint, for containers too: the forwarder also listens on the container gateway, units get AddHost=db-<id>, pooled and read endpoints, per-install CA (HA-PLAN H24).'
	},
	RELEASE_PHASE: {
		name: 'RELEASE_PHASE',
		// HA Wave 1, W5. Opt-in: a release command, readiness path, drain, stop timeout, canary and
		// per-app spread are refused while it is off, and rendered only to nodes with `release-phase`.
		default: false,
		area: 'workloads',
		description:
			'Release command run once per release before a rollout, readiness path, drain before stop, stop timeout, canary rollouts and per-app spread (HA-PLAN H25).'
	},
	OBJECT_STORE_AZURE: {
		name: 'OBJECT_STORE_AZURE',
		// HA Wave 1, W3. Opt-in until the backend passes the object-store conformance suite.
		default: false,
		area: 'storage',
		description: 'Azure Blob Storage as a backup target, PITR repository and platform store (HA-PLAN W3, G17).'
	},
	OBJECT_STORE_GCS: {
		name: 'OBJECT_STORE_GCS',
		// HA Wave 1, W3. Opt-in until the backend passes the object-store conformance suite.
		default: false,
		area: 'storage',
		description: 'Google Cloud Storage as a backup target, PITR repository and platform store (HA-PLAN W3, G17).'
	},
	INGRESS_SET: {
		name: 'INGRESS_SET',
		// HA Wave 2, W6. Opt-in: every node with the `ingress` role starts serving the full edge
		// payload, so a second ingress changes what those nodes serve. Off until M2's lab passes.
		default: false,
		area: 'networking',
		description: 'Every node with the ingress role serves the whole edge payload, not only the first ingress (HA-PLAN H17).'
	},
	SHARED_CERTIFICATES: {
		name: 'SHARED_CERTIFICATES',
		// HA Wave 2, W7. Opt-in: one ACME issue and fleet-wide distribution replace per-node issuance.
		default: false,
		area: 'networking',
		description: 'Issue each host certificate once, seal it and distribute it to every ingress by fingerprint (HA-PLAN H20).'
	},
	CONTROL_STANDBY: {
		name: 'CONTROL_STANDBY',
		// HA Wave 3, W9. Opt-in: a second control node can take over via the arbiter lease; agents
		// hold an address list and an epoch. Off until the W9 spec's model and lab pass.
		default: false,
		area: 'networking',
		description: 'Warm control-plane standby with an object-store lease, epoch fencing and an agent address list (HA-PLAN H21, C6).'
	},
	SYNC_REPLICA: {
		name: 'SYNC_REPLICA',
		// HA Wave 3, W10. Opt-in: `sync` databases block or downgrade on losing the synchronous set.
		default: false,
		area: 'databases',
		description: 'Recorded synchronous Postgres replica, two-step sync-set change and the on-sync-loss policy (HA-PLAN H23).'
	},
	PITR_REWIND: {
		name: 'PITR_REWIND',
		// HA Wave 3, W10. Opt-in: pgBackRest in the replica image, rewind. A backup from a replica
		// is deferred until pgBackRest has a two-host `pg1`/`pg2` config.
		default: false,
		area: 'backups',
		description: 'Replica PITR and pg_rewind when an old primary re-attaches (HA-PLAN W10).'
	},
	STEERING: {
		name: 'STEERING',
		// HA Wave 2, W8. Opt-in: a driver starts deciding which ingress nodes receive traffic.
		default: false,
		area: 'networking',
		description: 'Steering drivers (external-lb, dns-failover, vip, webhook) decide which ingress nodes receive traffic (HA-PLAN H18).'
	},
	SLO_OBJECTS: {
		name: 'SLO_OBJECTS',
		// HA Wave 4, W15. Opt-in: SLO objects, error budgets and burn alerts have no tuned defaults
		// yet, and a false target would page on day one. Off until lane B's evaluation is proven.
		default: false,
		area: 'platform',
		description: 'Service-level objectives per project with error budgets and burn alerts (HA-PLAN W15).'
	},
	EXTERNAL_PROBER: {
		name: 'EXTERNAL_PROBER',
		// HA Wave 4, W15. Opt-in: a prober outside the fleet starts reporting targets it is
		// registered for. Nothing listens while it is off.
		default: false,
		area: 'platform',
		description: 'Accept reports from an external prober used to observe the fleet from outside it (HA-PLAN W15).'
	},
	REGIONS: {
		name: 'REGIONS',
		// HA Wave 5, W13. Opt-in: a node region, `spread: region`, database standby regions and the
		// fenced region promotion. Control-plane placement and promotion only; no agent capability.
		default: false,
		area: 'platform',
		description:
			'Regions group zones: a node region, spread: region, a database standby region that never auto-promotes, and the fenced, human-confirmed region promotion (HA-PLAN H26). Once a region value is stored, downgrading the control plane is unsupported until it is put back.'
	},
	LOG_INDEX: {
		name: 'LOG_INDEX',
		// docs/LOGS.md §4.2 (LP2): the cursor indexer copies the SQLite hot tail into ClickHouse
		// `yoal.logs`. It only runs where the optional telemetry store is installed; 0 stops it and
		// sends every Explorer read to lite mode, without losing a line (SQLite stays the write path).
		default: true,
		area: 'platform',
		description:
			'Copy log lines into the ClickHouse search index (yoal.logs) for the Logs Explorer: facets, patterns, stats and fast search (docs/LOGS.md §4.2). Needs the telemetry store.'
	},
	EDGE_REQUEST_LOGS: {
		name: 'EDGE_REQUEST_LOGS',
		// docs/LOGS.md LP6: a kill switch. Read by the agent from its own environment, so a worker's
		// /etc/yoal/yoal.env needs the value too. Off stops X-Request-Id injection and access records;
		// the 1-minute traffic aggregates are unaffected.
		default: true,
		area: 'platform',
		description:
			'Edge request logs: Caddy injects and echoes X-Request-Id, and the agent ships every non-2xx/3xx access line plus a 10% sample of the rest to the Logs Explorer (docs/LOGS.md LP6). Set 0 to stop both.'
	},
	OTLP_LOGS: {
		name: 'OTLP_LOGS',
		// docs/LOGS.md LP7: a kill switch, read by the agent from its own environment. Off closes the
		// loopback /v1/logs receiver and stops injecting OTEL_* variables at the next apply.
		default: true,
		area: 'workloads',
		description:
			'OTLP logs: the agent receives OTLP/HTTP JSON logs on loopback and apps get OTEL_EXPORTER_OTLP_ENDPOINT and OTEL_SERVICE_NAME unless they set their own (docs/LOGS.md LP7). Set 0 to close the receiver.'
	},
	DISK_POOLS: {
		name: 'DISK_POOLS',
		// docs/POOLFS.md §7 (D268): opt-in. A pool mounts a FUSE filesystem over a node's disks and,
		// with replicas, moves file data between nodes; off until it has run on real fleets. Off
		// hides the Pool surfaces, refuses pool changes and leaves `pools` out of every desired
		// state. An agent only reconciles pools when the field is present, so a pool that already
		// runs (and the apps whose data is on it) keeps running untouched.
		default: false,
		area: 'storage',
		description:
			'Disk pools: join a node\'s disks into one tiered filesystem that moves hot files to fast disks, optionally replicated to other nodes, with built-in disk and network speed tests (docs/POOLFS.md). Set 0 to hide pools and refuse changes; running pools are left as they are.'
	},
	AGENT_DATAPLANE: {
		name: 'AGENT_DATAPLANE',
		// HA-PLANES H30: run live node-local data-path forwarding (ServiceForwarder,
		// ReplicaLinkForwarder, PublicDatabaseProxy) in an isolated yoal-dataplane.service unit so
		// yoal-agent restarts, crashes and upgrades drop zero connections. Opt-in until soaked.
		default: false,
		area: 'agents',
		description:
			'Isolate node-local DB/storage forwarding and autonomous primary discovery into yoal-dataplane.service so yoal-agent restarts drop zero connections (docs/HA-PLANES.md H30).'
	}
} as const satisfies Record<string, FeatureFlagDefinition>;

export type FeatureName = keyof typeof FEATURE_FLAGS;

/**
 * Flags that default off. Each needs a safety prerequisite before it may be on by default, and a
 * new entry needs a reason here, not just `default: false`.
 * - `DB_AUTO_PROMOTE`: automatic promotion without self-fencing can leave two primaries (HA-PLAN F1).
 * - `ENDPOINTS_GATEWAY`: changes how every attachment is reached; off until W4 passes its lab
 *   scenario (HA-PLAN H24, docs/build-plan/archive/HA-WAVE-1.md).
 * - `RELEASE_PHASE`: changes how every deploy rolls; off until W5 passes its lab scenario (H25).
 * - `OBJECT_STORE_AZURE`, `OBJECT_STORE_GCS`: new backends; off until each passes the
 *   object-store conformance suite (W3).
 * - `SLO_OBJECTS`, `EXTERNAL_PROBER`: W15's evaluation and outside-in prober are not tuned or
 *   proven until lane B passes its lab; off until then (docs/build-plan/archive/HA-WAVE-4.md).
 * - `REGIONS`: region promotion moves writes across regions with RPO = lag; off until W13 passes
 *   its weekly cloud drill (HA-PLAN H26, docs/build-plan/archive/HA-WAVE-5.md).
 * - `DISK_POOLS`: a FUSE daemon over operators' disks that moves and replicates file data; off
 *   until pools have run on real fleets (docs/POOLFS.md §7, D268).
 */
export const OPT_IN_FEATURES: ReadonlySet<FeatureName> = new Set<FeatureName>([
	'DB_AUTO_PROMOTE',
	'ENDPOINTS_GATEWAY',
	'RELEASE_PHASE',
	'OBJECT_STORE_AZURE',
	'OBJECT_STORE_GCS',
	'INGRESS_SET',
	'SHARED_CERTIFICATES',
	'STEERING',
	'CONTROL_STANDBY',
	'SYNC_REPLICA',
	'PITR_REWIND',
	'SLO_OBJECTS',
	'EXTERNAL_PROBER',
	'REGIONS',
	'DB_PUBLIC_ANYWHERE',
	'DISK_POOLS',
	'AGENT_DATAPLANE'
]);

export type FeatureFlags = {
	readonly [Name in FeatureName]: boolean;
};

export const FEATURE_FLAG_NAMES = Object.keys(FEATURE_FLAGS) as FeatureName[];

/** Resolved defaults, useful for tests and for services that were built without a config. */
export const DEFAULT_FEATURES: FeatureFlags = Object.freeze(
	Object.fromEntries(FEATURE_FLAG_NAMES.map((name) => [name, FEATURE_FLAGS[name].default])) as {
		[Name in FeatureName]: boolean;
	}
);

const TRUE_VALUES = new Set(['1', 'true', 'on', 'yes']);
const FALSE_VALUES = new Set(['0', 'false', 'off', 'no']);

/** `YOAL_FEATURE_<NAME>` for a registered flag. */
export function featureEnvKey(name: FeatureName): string {
	return `${FEATURE_ENV_PREFIX}${name}`;
}

/**
 * Parse one flag value. `undefined` means unset; unknown values are treated as unset (the caller
 * keeps the registry default) rather than failing the control plane at startup.
 */
export function parseFeatureFlagValue(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined;
	const normalized = value.trim().toLowerCase();
	if (TRUE_VALUES.has(normalized)) return true;
	if (FALSE_VALUES.has(normalized)) return false;
	return undefined;
}

/**
 * Flags that existed in an earlier release and were removed. Setting one is harmless: it is
 * ignored like any unknown `YOAL_FEATURE_*`, and `retiredFeatureFlagsSet` lets startup warn.
 */
export const RETIRED_FEATURE_FLAGS: Readonly<Record<string, string>> = Object.freeze({
	DB_CONSOLE: 'The D60 studio console was replaced by the native studio (D96); use YOAL_FEATURE_DB_STUDIO.'
});

/** Retired flags that are still set in `env`, with the reason each was removed. */
export function retiredFeatureFlagsSet(
	env: Record<string, string | undefined> = process.env
): { name: string; env: string; reason: string }[] {
	return Object.entries(RETIRED_FEATURE_FLAGS)
		.filter(([name]) => env[`${FEATURE_ENV_PREFIX}${name}`] !== undefined)
		.map(([name, reason]) => ({ name, env: `${FEATURE_ENV_PREFIX}${name}`, reason }));
}

/**
 * Resolve every registered flag from an env map. Unset or malformed values keep the registry
 * default, so a typo never turns a destructive feature on.
 */
export function parseFeatureFlags(
	env: Record<string, string | undefined> = process.env
): FeatureFlags {
	const flags = {} as Record<FeatureName, boolean>;
	for (const name of FEATURE_FLAG_NAMES) {
		flags[name] = parseFeatureFlagValue(env[featureEnvKey(name)]) ?? FEATURE_FLAGS[name].default;
	}
	return flags;
}
