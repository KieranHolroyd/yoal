import { KUBERNETES_ID_PREFIX, kubernetesReleaseImage, parseKubernetes, type WorkloadKubernetes } from './kubernetes.ts';
/**
 * Validation for everything that crosses the helper socket. The helper is the last line of
 * defence for a privileged process: it never trusts the control plane or the agent, never sees a
 * shell string, and rejects anything it cannot render as a fixed systemd unit.
 *
 * This module deliberately does not import `@yoal/contracts`: the helper ships without runtime
 * dependencies and validates the wire shape itself, so a compromised contract package cannot
 * widen the privileged surface.
 */

import {
	REGISTRY_ID_PREFIX,
	RegistryValidationError,
	assertRegistryId,
	parseRegistryProfile,
	registryImage,
	type WorkloadRegistry,
} from './registry.ts';
import { volumePathProblem } from './volumes.ts';

export const WORKLOAD_RUNTIMES = ['process', 'container', 'function', 'compose'] as const;
export type WorkloadRuntime = (typeof WORKLOAD_RUNTIMES)[number];

/** Module kinds workerd's `Worker.modules` union can load (docs/FUNCTIONS.md §4.3). */
export const FUNCTION_MODULE_TYPES = ['esm', 'cjs', 'text', 'data', 'wasm', 'python'] as const;
export type FunctionModuleType = (typeof FUNCTION_MODULE_TYPES)[number];

/**
 * Binding kinds the helper accepts. Keep in step with `functionBindingTypes` in
 * `@yoal/contracts` (function.ts): a kind missing here makes every deploy that uses it fail on
 * the node with a 400 while the control plane accepted it.
 */
export const FUNCTION_BINDING_TYPES = [
	'text',
	'json',
	'secret',
	'service',
	'app',
	'r2',
	'kv',
	'd1',
	'durable_object',
	'hyperdrive',
	'analytics_engine',
	'queue',
	'cache',
	'assets',
	'auth',
	'ai',
] as const;
export type FunctionBindingType = (typeof FUNCTION_BINDING_TYPES)[number];

/**
 * Bindings whose backing service keeps SQLite state on the shared `do-storage` disk service.
 * The helper only needs this to know whether the unit must expose the state directory (FN11).
 * Must match the agent renderers that set `requiresDurableStorage` (function-bindings/*.ts).
 */
export const DURABLE_FUNCTION_BINDING_TYPES = ['durable_object', 'kv', 'cache', 'd1'] as const;

export const WORKLOAD_STATUSES = ['pending', 'starting', 'running', 'failed', 'stopped'] as const;
export type WorkloadStatus = (typeof WORKLOAD_STATUSES)[number];

export const SECRET_DELIVERY_MODES = ['env', 'file'] as const;
export type SecretDeliveryMode = (typeof SECRET_DELIVERY_MODES)[number];

/** `^[A-Za-z0-9_-]+$` — workload ids, project ids and unit-name fragments. */
export const ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const SHA256_PATTERN = /^[a-f0-9]{64}$/;
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/;
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** The legacy shared network; kept as the fallback for desired state without an org id. */
export const DEFAULT_WORKLOAD_NETWORK = 'yoal-workloads';
export const ORG_NETWORK_PREFIX = 'yoal-org-';
export const NETWORK_NAME_PATTERN = /^yoal-(?:org-[a-z0-9][a-z0-9_-]*|workloads)$/;

/** Derive `yoal-org-<orgId>` exactly like the contract; it is never stored. */
export function orgNetworkName(orgId: string): string {
	const label = orgId
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return `${ORG_NETWORK_PREFIX}${label}`;
}

/** Resolve the network a workload joins: explicit name, org-derived name, then the legacy shared one. */
export function workloadNetworkName(workload: { orgId?: string; networkName?: string }): string {
	if (workload.networkName) return workload.networkName;
	if (workload.orgId) return orgNetworkName(workload.orgId);
	return DEFAULT_WORKLOAD_NETWORK;
}

const MAX_ID_LENGTH = 100;
const MAX_ENV_VALUE = 16_384;
const MAX_COMMAND_ARG = 1024;
const MAX_COMMAND_ARGS = 64;
const MAX_SECRETS = 128;
const MAX_SECRET_BYTES = 1_048_576;
const MAX_ACTIVATION_BYTES = 4_194_304;
const MAX_FUNCTION_MODULES = 512;
const MAX_FUNCTION_BINDINGS = 64;
const MAX_FUNCTION_FLAGS = 32;
const MAX_FUNCTION_CRONS = 8;
const MAX_FUNCTION_ASSET_GLOBS = 64;
const MAX_FUNCTION_CONFIG_BYTES = 512 * 1024;
const MAX_FUNCTION_SHIM_BYTES = 256 * 1024;
/** Extra embedded worker modules (binding services): bounded so one apply stays small. */
const MAX_FUNCTION_FILES = 16;
const MAX_FUNCTION_FILE_BYTES = 256 * 1024;
const MAX_FUNCTION_FILES_BYTES = 1024 * 1024;
const FUNCTION_FILE_NAME_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
/** The fixed credentials; a binding file may never shadow them. */
const RESERVED_FUNCTION_FILE_NAMES: ReadonlySet<string> = new Set(['function-config', 'function-shim']);
const COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const COMPATIBILITY_FLAG_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const WORKERD_VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const FUNCTION_UNIQUE_KEY_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const FUNCTION_ENV_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Raised for any malformed or unsafe request. Mapped to HTTP 400 by the server. */
/** Cloud shell ids (D236); the prefix is reserved for the `cloudShell` profile. */
export const CLOUD_SHELL_ID_PREFIX = 'csh_';
export const CLOUD_SHELL_ID = /^csh_[A-Za-z0-9]{1,64}$/;
/** Home disk sizes a cloud shell may ask for, in MiB. */
export const CLOUD_SHELL_DISK_MB = { min: 256, max: 8192 } as const;

export class ValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ValidationError';
	}
}

export interface SecretRef {
	name: string;
	version?: number;
	delivery: SecretDeliveryMode;
}

export interface WorkloadVolumeMount {
	id: string;
	mountPath: string;
	readOnly: boolean;
	backing: 'node_volume' | 'state_dir';
	nodeVolumeId?: string;
}

/** One module in a function bundle. `name` is a path relative to the release root. */
export interface WorkloadFunctionModule {
	name: string;
	type: FunctionModuleType;
	sha256: string;
}

/**
 * A resolved binding. The helper only needs the name, the kind and the few identity fields that
 * decide the unit (Durable Object storage). It never reads a secret value, an upstream or any
 * other property out of the wire into a unit.
 */
export interface WorkloadFunctionBinding {
	name: string;
	type: FunctionBindingType;
	/** `durable_object`: the class the user Worker exports. */
	className?: string;
	/** `durable_object`: the stable namespace key rendered into the config. */
	uniqueKey?: string;
	/** `hyperdrive`, `r2`: prefix of the attached resource's activation env variables. */
	envPrefix?: string;
	/** `kv`, `d1`, `queue`: stable namespace id, one per binding. */
	namespaceId?: string;
}

/**
 * The resolved function spec a node runs (docs/FUNCTIONS.md §4.3). It is agent-rendered data,
 * never a command line: every value that reaches a unit has been validated here.
 */
export interface WorkloadFunction {
	main: string;
	modules: WorkloadFunctionModule[];
	compatibilityDate: string;
	compatibilityFlags: string[];
	bindings: WorkloadFunctionBinding[];
	triggers: { crons: string[] };
	assets: { directory: string; runWorkerFirst: string[] } | null;
	idleStopSeconds: number;
	workerdVersion: string;
}

/**
 * Extra worker source modules embedded beside the config (binding services). Keyed by the
 * systemd credential name the capnp config refers to with `embed "<name>"`.
 */
export type WorkloadFunctionExtraFiles = Record<string, string>;

/** The agent-rendered workerd config, shim and optional binding modules. */
export interface WorkloadFunctionFiles {
	config: string;
	shim: string;
	files?: WorkloadFunctionExtraFiles;
}

/** True when a binding needs the shared `do-storage` disk service (FN11). */
export function functionNeedsDurableStorage(fn: WorkloadFunction): boolean {
	return fn.bindings.some((binding) =>
		(DURABLE_FUNCTION_BINDING_TYPES as readonly string[]).includes(binding.type),
	);
}

/** One container in a compose stack. Names are DNS labels; images are validated below. */
export interface WorkloadComposeService {
	name: string;
	image: string;
	command?: string[];
	env: Record<string, string>;
	secrets: string[];
	ports: number[];
	dependsOn: string[];
	volumes: Array<{ name: string; mountPath: string; readOnly: boolean }>;
	memoryMb: number;
	cpus: number;
}

/** The compose block the helper renders into one Quadlet per service (docs/COMPOSE.md). */
export interface WorkloadCompose {
	volumes: Array<{ name: string }>;
	services: WorkloadComposeService[];
	routes: Array<{
		service: string;
		port: number;
		host?: string;
		healthPath: string;
		primary: boolean;
		hostPort?: number;
	}>;
}

export interface WorkloadDesired {
	id: string;
	projectId: string;
	projectSlug: string;
	deploymentId: string;
	/** Owning org (plan 04b); when absent the legacy shared network is used. */
	orgId?: string;
	/** Explicit network name; normally derived from `orgId`. */
	networkName?: string;
	runtime: WorkloadRuntime;
	status: WorkloadStatus;
	release: string | null;
	upstream: string;
	memoryMb: number;
	cpus: number;
	port: number;
	healthPath: string;
	socketActivation: boolean;
	activationVersion: string;
	env: Record<string, string>;
	secrets: SecretRef[];
	dataSizeMb: number | null;
	/**
	 * Optional because the current contract does not carry them yet. The agent forwards them when
	 * present; otherwise a process workload defaults to `bun run start` and a container workload
	 * fails with a clear message naming `image`.
	 */
	command?: string[];
	/** Process apps on the node's pinned Node.js (D125); absent means Bun. */
	engine?: 'node';
	image?: string;
	/**
	 * Managed database profile (D55, D61). When present the helper renders a fixed unit: the image,
	 * user, mounts and container port all come from the helper's own registry, never the wire.
	 */
	database?: WorkloadDatabase;
	/** PgBouncer sidecar host port (managed databases only). */
	pooler?: { port: number };
	/**
	 * Managed object storage profile (S1). Like `database`, only `engine` + `version` matter here:
	 * the image (pinned by digest), user, mounts and container port come from `STORAGE_ENGINES`.
	 * The agent's bucket/user desired state is accepted on the wire but never reaches a unit.
	 */
	objectStorage?: WorkloadObjectStorage;
	/** The platform registry (docs/REGISTRY.md G1): zot, image and config derived by the helper. */
	registry?: WorkloadRegistry;
	/**
	 * Managed queue broker profile (D111). Like `database`, only `engine`, `version` and the store
	 * cap matter: image, user, mounts, config and container port come from `BROKER_ENGINES`.
	 */
	broker?: WorkloadBroker;
	/** Managed AI model server profile (docs/AI.md AI8): offline read-only container + weights cache. */
	aiServer?: WorkloadAiServer;
	/** A managed Kubernetes machine (docs/KUBERNETES.md); image, flags and mounts are the helper's. */
	kubernetes?: WorkloadKubernetes;
	/**
	 * A person's cloud shell (D236): a `csh_…` worker whose home is a loop-mounted ext4 disk of
	 * `diskMb`. The disk's location, mount and sandbox are the helper's; only the size travels.
	 */
	cloudShell?: { diskMb: number };
	/** Disk for the data dir (D169); resolved and verified against the helper's registry. */
	volumeId?: string;
	/** App volumes mounted into this workload (plan 07); ids and mount points only, never paths. */
	volumes?: WorkloadVolumeMount[];
	/** Worker (plan 21): no published port. */
	ingress?: 'none';
	/**
	 * Functions only (D110): the resolved manifest the agent rendered. The helper writes the
	 * workerd config from `functionFiles` and starts the pinned binary; this spec never becomes a
	 * command line.
	 */
	function?: WorkloadFunction;
	/** Compose only: services and their routes, validated by `parseWorkloadCompose`. */
	compose?: WorkloadCompose;
	/**
	 * Ephemeral CI runner profile (plan 21). The helper derives the fixed entrypoint, `Restart=no`,
	 * `Pull=newer` and a writable, throwaway root from it; nothing about it comes from the wire.
	 */
	runner?: { provider: 'github' };
	/**
	 * Workload identity (IAM.md I18): mount `/run/yoal/identity/<id>/token` at
	 * `/var/run/yoal/token`. Only the marker travels in desired state; the token is activation.
	 */
	identity?: true;
	/**
	 * Container and compose apps (HA-PLAN H24): `AddHost=<host>:<address>` lines, so `db-<id>`
	 * resolves to the node's container gateway, where the agent's endpoint forwarder listens.
	 * Validated by `parseAddHosts`; the unit renderer writes only these two fields.
	 */
	addHosts?: ContainerAddHost[];
	/** HA-PLAN H25: systemd's `TimeoutStopSec` for this copy; absent keeps today's fixed 30 s. */
	stopTimeoutSeconds?: number;

}

export interface ContainerAddHost {
	host: string;
	address: string;
}

/** Most `AddHost` lines one container takes; mirrors the contract. */
export const MAX_ADD_HOSTS = 64;
/**
 * An `AddHost` name: one lowercase DNS label for a managed service alias (`db-<id>`, `db-<id>-pool`,
 * `s3-<id>`), never an arbitrary name an app or the registry relies on.
 */
const ADD_HOST_PATTERN = /^(?:db|s3)-[a-z0-9](?:[a-z0-9_-]{0,58}[a-z0-9])?$/;

/** `a.b.c.d` in 10/8, 172.16/12, 192.168/16 or 100.64/10: a container gateway, never a public address. */
export function isPrivateIpv4(value: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
	if (!match) return false;
	const octets = match.slice(1).map(Number);
	if (octets.some((octet, index) => octet > 255 || String(octet) !== match[index + 1])) return false;
	const [a, b] = octets as [number, number, number, number];
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** Validate `workload.addHosts` (HA-PLAN H24). Duplicate names are refused, not merged. */
export function parseAddHosts(value: unknown): ContainerAddHost[] {
	if (!Array.isArray(value)) throw new ValidationError('workload.addHosts must be an array');
	if (value.length > MAX_ADD_HOSTS) throw new ValidationError(`workload.addHosts takes at most ${MAX_ADD_HOSTS} entries`);
	const seen = new Set<string>();
	return value.map((entry, index) => {
		const record = assertRecord(entry, `workload.addHosts[${index}]`);
		const host = record.host;
		const address = record.address;
		if (typeof host !== 'string' || !ADD_HOST_PATTERN.test(host))
			throw new ValidationError(`workload.addHosts[${index}].host must be a managed service alias (db-<id>, s3-<id>)`);
		if (typeof address !== 'string' || !isPrivateIpv4(address))
			throw new ValidationError(`workload.addHosts[${index}].address must be a private IPv4 gateway address`);
		if (seen.has(host)) throw new ValidationError(`workload.addHosts names ${host} twice`);
		seen.add(host);
		return { host, address };
	});
}

/**
 * The helper's own copy of the engine registry (D61). It is deliberately not imported from
 * `@yoal/contracts`: a wider contract must not widen what the privileged helper will run.
 */
/**
 * The helper's own engine registry (D61, D95). It maps `engine` + `version` from the wire to a
 * fixed image, user, port and the env names its verbs read back; nothing here comes from the
 * control plane. The images are each vendor's official ones.
 *
 * - `env` names the owner user / password / database variables in the container env file, which
 *   the control plane writes with the same names (`databaseEngineRegistry.containerEnv`).
 * - `cli` is the in-container client the fixed verbs exec (never a shell).
 */
export const DATABASE_ENGINES = {
	postgres: {
		versions: ['16', '17', '18'],
		/**
		 * The alpine image's `postgres` user and group. 18 runs the Debian pgvector image (D124) under
		 * the same uid: its entrypoint maps an unknown uid with nss_wrapper, so data dirs, PITR files
		 * and restores keep one owner across versions.
		 */
		uid: 70,
		gid: 70,
		containerPort: 5432,
		image: (version: string) =>
			Number(version) >= 18
				? 'docker.io/pgvector/pgvector:0.8.7-pg18-trixie'
				: `docker.io/library/postgres:${version}-alpine`,
		env: { user: 'POSTGRES_USER', password: 'POSTGRES_PASSWORD', database: 'POSTGRES_DB' },
		cli: 'psql',
	},
	mysql: {
		versions: ['8.4', '9.7'],
		/** The official image's `mysql` user and group. */
		uid: 999,
		gid: 999,
		containerPort: 3306,
		image: (version: string) => `docker.io/library/mysql:${version}`,
		env: { user: 'MYSQL_USER', password: 'MYSQL_PASSWORD', database: 'MYSQL_DATABASE' },
		cli: 'mysql',
	},
	mariadb: {
		versions: ['11.4', '11.8'],
		/** The official image's `mysql` user and group. */
		uid: 999,
		gid: 999,
		containerPort: 3306,
		image: (version: string) => `docker.io/library/mariadb:${version}`,
		env: { user: 'MARIADB_USER', password: 'MARIADB_PASSWORD', database: 'MARIADB_DATABASE' },
		cli: 'mariadb',
	},
	mongodb: {
		versions: ['8.0', '9.0'],
		/** The official image's `mongodb` user and group. */
		uid: 999,
		gid: 999,
		containerPort: 27017,
		image: (version: string) => `docker.io/library/mongo:${version}`,
		env: {
			user: 'MONGO_INITDB_ROOT_USERNAME',
			password: 'MONGO_INITDB_ROOT_PASSWORD',
			database: 'MONGO_INITDB_DATABASE',
		},
		cli: 'mongosh',
	},
	valkey: {
		versions: ['8.1', '9.1'],
		/** The alpine image's `valkey` user (999) and group (1000). */
		uid: 999,
		gid: 1000,
		containerPort: 6379,
		image: (version: string) => `docker.io/valkey/valkey:${version}-alpine`,
		env: { user: 'VALKEY_USER', password: 'VALKEY_PASSWORD', database: null },
		cli: 'valkey-cli',
	},
	redis: {
		versions: ['8.8', '8.10'],
		/** The alpine image's `redis` user (999) and group (1000). */
		uid: 999,
		gid: 1000,
		containerPort: 6379,
		image: (version: string) => `docker.io/library/redis:${version}-alpine`,
		env: { user: 'REDIS_USER', password: 'REDIS_PASSWORD', database: null },
		cli: 'redis-cli',
	},
	clickhouse: {
		versions: ['26.3', '26.8'],
		/** The image's `clickhouse` user and group (101 in both the Ubuntu and Alpine images). */
		uid: 101,
		gid: 101,
		/** HTTP; native TCP 9000 is reachable on the org network but not published. */
		containerPort: 8123,
		image: (version: string) => `docker.io/clickhouse/clickhouse-server:${version}`,
		env: { user: 'CLICKHOUSE_USER', password: 'CLICKHOUSE_PASSWORD', database: 'CLICKHOUSE_DB' },
		cli: 'clickhouse-client',
	},
} as const satisfies Record<
	string,
	{
		versions: readonly string[];
		uid: number;
		gid: number;
		containerPort: number;
		image: (version: string) => string;
		env: { user: string; password: string; database: string | null };
		cli: string;
	}
>;
export type DatabaseEngine = keyof typeof DATABASE_ENGINES;

/**
 * Yoal-built Postgres image variants (D126): the pinned pgvector image plus PostGIS or pg_cron,
 * built from `docker/postgres/Dockerfile`. Same uid, entrypoint and lockdown as the base image.
 * The contract has its own copy (`YOAL_POSTGRES_IMAGE`); a mismatch is rejected like any image.
 */
export const POSTGRES_VARIANTS = {
	postgis: { versions: ['18'] },
	pg_cron: { versions: ['18'] },
} as const;
export type PostgresVariant = keyof typeof POSTGRES_VARIANTS;
const YOAL_POSTGRES_IMAGE = 'ghcr.io/kieranholroyd/yoal-postgres';
const YOAL_POSTGRES_IMAGE_REVISION = '1';

/**
 * The Postgres image a PITR-enabled database runs (docs/PITR.md): the pinned pgvector image plus
 * pgBackRest, built from `docker/postgres-pitr/Dockerfile` and published by
 * `.github/workflows/postgres-pitr-image.yml`. Postgres runs `archive_command` in its own
 * container, so only this image can archive WAL; 16/17 (alpine) and the D126 variants have no
 * PITR build yet. The tag is immutable (the workflow never overwrites one); once published, the
 * digest is pinned here and in the contract (`POSTGRES_PITR_IMAGE_DIGEST`). Same uid, entrypoint
 * and lockdown as the base image.
 */
export const POSTGRES_PITR_VERSIONS = ['18'] as const;
const POSTGRES_PITR_IMAGE = 'ghcr.io/kieranholroyd/yoal-postgres-pitr';
const POSTGRES_PITR_IMAGE_REVISION = '1';
const POSTGRES_PITR_IMAGE_DIGEST: string | null = null;

/** The PITR image for a Postgres major version; the contract's `postgresPitrImage` must agree. */
export function postgresPitrImage(version: string): string {
	if (!(POSTGRES_PITR_VERSIONS as readonly string[]).includes(version))
		throw new ValidationError(`PITR needs Postgres ${POSTGRES_PITR_VERSIONS.join(', ')}; ${version} has no pgBackRest image`);
	const tag = `${POSTGRES_PITR_IMAGE}:${version}-${POSTGRES_PITR_IMAGE_REVISION}`;
	return POSTGRES_PITR_IMAGE_DIGEST ? `${tag}@${POSTGRES_PITR_IMAGE_DIGEST}` : tag;
}

export interface WorkloadDatabase {
	engine: DatabaseEngine;
	version: string;
	/** Yoal-built Postgres variant (D126); absent means the engine's own image. */
	variant?: PostgresVariant;
	/** WAL archiving for PITR (docs/PITR.md); omitted when the feature is off. */
	pitr?: {
		stanza: string;
		archiveTimeoutSeconds: number;
		/** D292: the repository is on this mounted network share (`<name>/<pathPrefix>/<stanza>`). */
		repoShare?: { name: string; protocol: 'nfs' | 'smb'; pathPrefix: string };
	};
	/** Render Postgres with the helper-generated certificate (YOAL_FEATURE_DB_TLS). */
	tls?: boolean;
	/** Streaming read replica (C7): the standby unit variant, streaming from this slot. */
	replica?: { slot: string };
	/**
	 * HA-PLAN W10: render `wal_log_hints=on`, so an old cluster without data checksums can still be
	 * rewound (`pg_rewind` needs one of the two). Omitted while `PITR_REWIND` is off.
	 */
	pgRewind?: boolean;
}

/** Workload ids of managed databases carry this prefix; `purge` accepts these and `st_` ids. */
export const DATABASE_ID_PREFIX = 'db_';
/** Read replicas of a database (C7): `db_dbr_<hex>`, still inside the database profile. */
export const DATABASE_REPLICA_ID_PREFIX = 'db_dbr_';

/** The image the helper runs for a database profile. */
export function databaseImage(database: WorkloadDatabase): string {
	// WAL archiving needs pgBackRest inside the Postgres container (docs/PITR.md).
	if (database.pitr) return postgresPitrImage(database.version);
	if (database.variant)
		return `${YOAL_POSTGRES_IMAGE}:${database.version}-${database.variant}-${YOAL_POSTGRES_IMAGE_REVISION}`;
	return DATABASE_ENGINES[database.engine].image(database.version);
}

/** `db-<hex>`: DNS alias on the workload's org network (or the legacy shared network); same derivation as the contract. */
export function databaseAlias(id: string): string {
	return `db-${id.replace(/^db_/, '').toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

export function parseDatabase(value: unknown, label = 'workload.database'): WorkloadDatabase {
	const record = assertRecord(value, label);
	const engine = record.engine;
	if (typeof engine !== 'string' || !Object.hasOwn(DATABASE_ENGINES, engine))
		throw new ValidationError(`${label}.engine must be one of ${Object.keys(DATABASE_ENGINES).join(', ')}`);
	const info = DATABASE_ENGINES[engine as DatabaseEngine];
	const version = record.version;
	if (typeof version !== 'string' || !(info.versions as readonly string[]).includes(version))
		throw new ValidationError(`${label}.version must be one of ${info.versions.join(', ')}`);
	for (const key of Object.keys(record)) {
		if (key !== 'engine' && key !== 'version' && key !== 'variant' && key !== 'pitr' && key !== 'tls' && key !== 'replica' && key !== 'pgRewind')
			throw new ValidationError(`${label}.${key} is not supported`);
	}
	const parsed: WorkloadDatabase = { engine: engine as DatabaseEngine, version };
	if (record.variant !== undefined) {
		const variant = record.variant;
		if (typeof variant !== 'string' || !Object.hasOwn(POSTGRES_VARIANTS, variant))
			throw new ValidationError(`${label}.variant must be one of ${Object.keys(POSTGRES_VARIANTS).join(', ')}`);
		const versions: readonly string[] = POSTGRES_VARIANTS[variant as PostgresVariant].versions;
		if (engine !== 'postgres' || !versions.includes(version))
			throw new ValidationError(`${label}.variant ${variant} is only supported for postgres ${versions.join(', ')}`);
		parsed.variant = variant as PostgresVariant;
	}
	// WAL archiving and the helper-generated certificate are Postgres features (docs/DATABASES.md §17).
	if (engine !== 'postgres' && (record.pitr !== undefined || record.tls === true))
		throw new ValidationError(`${label}.pitr and ${label}.tls are only supported for postgres`);
	if (record.pitr !== undefined) {
		const pitr = assertRecord(record.pitr, `${label}.pitr`);
		const stanza = assertString(pitr.stanza, `${label}.pitr.stanza`, { max: 64 });
		if (!/^[A-Za-z0-9_-]{1,64}$/.test(stanza))
			throw new ValidationError(`${label}.pitr.stanza must match ^[A-Za-z0-9_-]{1,64}$`);
		parsed.pitr = {
			stanza,
			archiveTimeoutSeconds:
				pitr.archiveTimeoutSeconds === undefined
					? 60
					: assertInteger(pitr.archiveTimeoutSeconds, `${label}.pitr.archiveTimeoutSeconds`, 1, 3600),
		};
		for (const key of Object.keys(pitr)) {
			if (key !== 'stanza' && key !== 'archiveTimeoutSeconds' && key !== 'repoShare')
				throw new ValidationError(`${label}.pitr.${key} is not supported`);
		}
		if (pitr.repoShare !== undefined) {
			const share = assertRecord(pitr.repoShare, `${label}.pitr.repoShare`);
			const name = assertString(share.name, `${label}.pitr.repoShare.name`, { max: 40 });
			if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(name))
				throw new ValidationError(`${label}.pitr.repoShare.name is not a share name`);
			if (share.protocol !== 'nfs' && share.protocol !== 'smb')
				throw new ValidationError(`${label}.pitr.repoShare.protocol must be "nfs" or "smb"`);
			const pathPrefix = share.pathPrefix === undefined ? '' : assertString(share.pathPrefix, `${label}.pitr.repoShare.pathPrefix`, { min: 0, max: 300 });
			if (!/^[A-Za-z0-9._/-]*$/.test(pathPrefix) || (pathPrefix !== '' && pathPrefix.split('/').some((part) => part === '' || part === '.' || part === '..')))
				throw new ValidationError(`${label}.pitr.repoShare.pathPrefix must be a normalized relative folder`);
			for (const key of Object.keys(share))
				if (key !== 'name' && key !== 'protocol' && key !== 'pathPrefix')
					throw new ValidationError(`${label}.pitr.repoShare.${key} is not supported`);
			parsed.pitr.repoShare = { name, protocol: share.protocol, pathPrefix };
		}
		// Only the standard image has a pgBackRest build (docs/PITR.md).
		if (parsed.variant || !(POSTGRES_PITR_VERSIONS as readonly string[]).includes(version))
			throw new ValidationError(
				`${label}.pitr is only supported for standard postgres ${POSTGRES_PITR_VERSIONS.join(', ')}`,
			);
	}
	if (record.tls !== undefined) {
		if (typeof record.tls !== 'boolean') throw new ValidationError(`${label}.tls must be a boolean`);
		parsed.tls = record.tls;
	}
	if (record.pgRewind !== undefined) {
		if (typeof record.pgRewind !== 'boolean') throw new ValidationError(`${label}.pgRewind must be a boolean`);
		if (engine !== 'postgres') throw new ValidationError(`${label}.pgRewind is only supported for postgres`);
		parsed.pgRewind = record.pgRewind;
	}
	if (record.replica !== undefined) {
		// Streaming replicas are Postgres-only; they archive only once promoted.
		if (engine !== 'postgres') throw new ValidationError(`${label}.replica is only supported for postgres`);
		if (parsed.pitr && !parsed.pgRewind) throw new ValidationError(`${label}.replica cannot be combined with ${label}.pitr`);
		const replica = assertRecord(record.replica, `${label}.replica`);
		for (const key of Object.keys(replica))
			if (key !== 'slot') throw new ValidationError(`${label}.replica.${key} is not supported`);
		if (typeof replica.slot !== 'string' || !/^yoal_[a-z0-9_]{1,56}$/.test(replica.slot))
			throw new ValidationError(`${label}.replica.slot must match ^yoal_[a-z0-9_]{1,56}$`);
		parsed.replica = { slot: replica.slot };
	}
	return parsed;
}

/** `db_` ids only, so a purge can never point at an app's data directory. */
export function assertDatabaseId(value: unknown, label = 'database id'): string {
	const id = assertId(value, label);
	if (!id.startsWith(DATABASE_ID_PREFIX) || id.length === DATABASE_ID_PREFIX.length)
		throw new ValidationError(`${label} must start with "${DATABASE_ID_PREFIX}"`);
	return id;
}

/**
 * The helper's own copy of the object-storage registry (S1, same reasoning as D61). Images are
 * pinned by digest: the wire names a tag, the helper runs only the digest it knows.
 */
export const STORAGE_ENGINES = {
	rustfs: {
		versions: ['1.0.4'],
		/** The image's `rustfs` user and group. */
		uid: 10001,
		gid: 10001,
		containerPort: 9000,
		images: {
			'1.0.4': 'docker.io/rustfs/rustfs:1.0.4@sha256:ed9210d6411d77ffceb70d94b964a3cb7d225983368bc25bebe01e995293dcc2',
		} as Record<string, string>,
		/** The tag the control plane sends (`storageImage` in the contract). */
		tag: (version: string) => `docker.io/rustfs/rustfs:${version}`,
	},
} as const;
export type StorageEngine = keyof typeof STORAGE_ENGINES;

export interface WorkloadObjectStorage {
	engine: StorageEngine;
	version: string;
}

/** Workload ids of storage instances carry this prefix; `purge` accepts them too. */
export const STORAGE_ID_PREFIX = 'st_';

/**
 * Fixed RustFS settings, forced into the env file whatever the wire says. The empty log directory
 * overrides the image's `/logs` default so logs go to stdout and the journal.
 */
export const STORAGE_ENV: Readonly<Record<string, string>> = {
	RUSTFS_VOLUMES: '/data',
	RUSTFS_ADDRESS: ':9000',
	RUSTFS_CONSOLE_ENABLE: 'false',
	RUSTFS_OBS_LOG_DIRECTORY: '',
};

/** The digest-pinned image the helper runs for a storage profile. */
export function storageImage(storage: WorkloadObjectStorage): string {
	const image = STORAGE_ENGINES[storage.engine].images[storage.version];
	if (!image) throw new ValidationError(`No pinned image for ${storage.engine} ${storage.version}`);
	return image;
}

/** `s3-<hex>`: DNS alias on the workload's org network (or the legacy shared network); same derivation as the contract. */
export function storageAlias(id: string): string {
	return `s3-${id.replace(/^st_/, '').toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

/** Agent-side desired state the helper accepts and ignores (buckets and keys are converged over S3). */
const STORAGE_AGENT_KEYS = new Set(['buckets', 'users', 'deleteBuckets', 'keysVersion']);

export function parseObjectStorage(value: unknown, label = 'workload.objectStorage'): WorkloadObjectStorage {
	const record = assertRecord(value, label);
	const engine = record.engine;
	if (typeof engine !== 'string' || !Object.hasOwn(STORAGE_ENGINES, engine))
		throw new ValidationError(`${label}.engine must be one of ${Object.keys(STORAGE_ENGINES).join(', ')}`);
	const info = STORAGE_ENGINES[engine as StorageEngine];
	const version = record.version;
	if (typeof version !== 'string' || !(info.versions as readonly string[]).includes(version))
		throw new ValidationError(`${label}.version must be one of ${info.versions.join(', ')}`);
	for (const key of Object.keys(record)) {
		if (key !== 'engine' && key !== 'version' && !STORAGE_AGENT_KEYS.has(key))
			throw new ValidationError(`${label}.${key} is not supported`);
	}
	return { engine: engine as StorageEngine, version };
}

/** `st_` ids only. */
export function assertStorageId(value: unknown, label = 'storage id'): string {
	const id = assertId(value, label);
	if (!id.startsWith(STORAGE_ID_PREFIX) || id.length === STORAGE_ID_PREFIX.length)
		throw new ValidationError(`${label} must start with "${STORAGE_ID_PREFIX}"`);
	return id;
}

/**
 * The helper's own copy of the queue-broker registry (D111, same reasoning as D61): a wider
 * contract must not widen what the privileged helper will run. NATS runs as a static binary, so
 * the uid is ours to pick; the data dir and config are chowned to it.
 */
export const BROKER_ENGINES = {
	nats: {
		versions: ['2.11', '2.12'],
		uid: 4222,
		gid: 4222,
		containerPort: 4222,
		image: (version: string) => `docker.io/library/nats:${version}-alpine`,
	},
} as const satisfies Record<
	string,
	{ versions: readonly string[]; uid: number; gid: number; containerPort: number; image: (version: string) => string }
>;
export type BrokerEngine = keyof typeof BROKER_ENGINES;

export interface WorkloadBroker {
	engine: BrokerEngine;
	version: string;
	/** Persistent store cap in MB, written into the engine's config. */
	storageMb: number;
}

/** Workload ids of brokers carry this prefix; `purge` accepts them too. */
export const BROKER_ID_PREFIX = 'mq_';

/** Workload ids of managed AI model servers carry this prefix (docs/AI.md AI7). */
export const AI_SERVER_ID_PREFIX = 'ais_';
/** Host directory holding verified content-addressed model weight revisions (docs/AI.md AI6). */
export const AI_MODELS_ROOT = '/var/lib/yoal/models';
/**
 * Dedicated Podman bridge network for AI model servers (AI8).
 *
 * Uses a normal (non-`Internal=true`) bridge with a fixed host interface (`AI_SERVER_BRIDGE`) and
 * DNS disabled, paired with an nftables egress guard (`table inet yoal-ai-egress`) that drops all
 * container-initiated traffic leaving the bridge. Podman's `Internal=true` breaks host-loopback
 * `PublishPort=127.0.0.1:<port>:<containerPort>` forwarding under Netavark (connections time out).
 * Renamed from `yoal-ai-internal` so upgraded nodes create the non-internal bridge cleanly without
 * hitting "network is in use" while existing model containers migrate off the old internal network.
 */
export const AI_INTERNAL_NETWORK = 'yoal-ai';
/** Fixed Linux bridge interface name for `AI_INTERNAL_NETWORK`, referenced by `yoal-ai-egress`. */
export const AI_SERVER_BRIDGE = 'yoal-ai0';

export const AI_ENGINE_IDS = ['vllm', 'llama.cpp', 'tei', 'yoal-tasks', 'yoal-tasks-docling', 'whisper', 'custom'] as const;
export type AiEngineId = (typeof AI_ENGINE_IDS)[number];

export interface WorkloadAiServer {
	engine: AiEngineId;
	engineVersion: string;
	modelName: string;
	manifestHash: string;
	containerPort: number;
	readinessPath: string;
	args: string[];
	engineEnv: Record<string, string>;
	shmSizeMb?: number;
}

/** Fixed image prefix allowlist per built-in engine (AI8). */
const AI_ENGINE_IMAGE_PREFIXES: Record<Exclude<AiEngineId, 'custom'>, readonly string[]> = {
	'yoal-tasks': ['ghcr.io/kieranholroyd/yoal-tasks:'],
	'yoal-tasks-docling': ['ghcr.io/kieranholroyd/yoal-tasks-docling:'],
	'llama.cpp': ['ghcr.io/ggml-org/llama.cpp:'],
	tei: ['ghcr.io/huggingface/text-embeddings-inference:'],
	whisper: ['ghcr.io/kieranholroyd/yoal-whisper:'],
	vllm: ['docker.io/vllm/vllm-openai:', 'public.ecr.aws/q9t5s3a7/vllm-cpu-release-repo:'],
};

const AI_FORBIDDEN_ARG_PATTERNS = [/--trust-remote-code/i, /VLLM_SERVER_DEV_MODE/i, /[\r\n\0]/];

export function aiServerAlias(id: string): string {
	return `ais-${id.replace(/^ais_/, '').toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 12)}`;
}

export function assertAiServerId(value: unknown, label = 'ai server id'): string {
	const id = assertId(value, label);
	if (!id.startsWith(AI_SERVER_ID_PREFIX) || id.length === AI_SERVER_ID_PREFIX.length)
		throw new ValidationError(`${label} must start with "${AI_SERVER_ID_PREFIX}"`);
	return id;
}

export function parseAiServer(value: unknown, label = 'workload.aiServer'): WorkloadAiServer {
	const record = assertRecord(value, label);
	const engine = record.engine;
	if (typeof engine !== 'string' || !(AI_ENGINE_IDS as readonly string[]).includes(engine))
		throw new ValidationError(`${label}.engine must be one of ${AI_ENGINE_IDS.join(', ')}`);
	if (engine === 'custom')
		throw new ValidationError(`${label}.engine "custom" is not enabled yet`);
	const engineVersion = record.engineVersion;
	if (typeof engineVersion !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(engineVersion))
		throw new ValidationError(`${label}.engineVersion is invalid`);
	const modelName = record.modelName;
	if (typeof modelName !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,78}[a-z0-9]$/.test(modelName))
		throw new ValidationError(`${label}.modelName is invalid`);
	const manifestHash = record.manifestHash;
	if (typeof manifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(manifestHash))
		throw new ValidationError(`${label}.manifestHash must be a 64-character hex SHA-256`);
	const containerPort = assertPort(record.containerPort, `${label}.containerPort`);
	const readinessPath = record.readinessPath;
	if (typeof readinessPath !== 'string' || !readinessPath.startsWith('/') || readinessPath.length > 128 || /[\s\r\n\0]/.test(readinessPath))
		throw new ValidationError(`${label}.readinessPath must be a clean HTTP path`);

	const rawArgs = record.args === undefined ? [] : record.args;
	if (!Array.isArray(rawArgs) || rawArgs.length > 64)
		throw new ValidationError(`${label}.args must be an array of at most 64 strings`);
	const args: string[] = [];
	for (let i = 0; i < rawArgs.length; i++) {
		const item = rawArgs[i];
		if (typeof item !== 'string' || item.length === 0 || item.length > 512)
			throw new ValidationError(`${label}.args[${i}] must be a non-empty string`);
		if (AI_FORBIDDEN_ARG_PATTERNS.some((re) => re.test(item)))
			throw new ValidationError(`${label}.args[${i}] contains a forbidden option`);
		args.push(item);
	}

	const rawEnv = record.engineEnv === undefined ? {} : assertRecord(record.engineEnv, `${label}.engineEnv`);
	const engineEnv: Record<string, string> = {};
	for (const [k, v] of Object.entries(rawEnv)) {
		if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k)) throw new ValidationError(`${label}.engineEnv.${k} has an invalid name`);
		if (typeof v !== 'string' || v.length > 512 || /[\r\n\0]/.test(v))
			throw new ValidationError(`${label}.engineEnv.${k} has an invalid value`);
		if (k === 'VLLM_SERVER_DEV_MODE')
			throw new ValidationError(`${label}.engineEnv.${k} is forbidden`);
		engineEnv[k] = v;
	}

	const shmSizeMb =
		record.shmSizeMb === undefined ? undefined : assertInteger(record.shmSizeMb, `${label}.shmSizeMb`, 16, 65536);

	return {
		engine: engine as AiEngineId,
		engineVersion,
		modelName,
		manifestHash,
		containerPort,
		readinessPath,
		args,
		engineEnv,
		...(shmSizeMb !== undefined ? { shmSizeMb } : {}),
	};
}

export function isAllowedAiImage(engine: AiEngineId, image: string): boolean {
	if (engine === 'custom') return false;
	return AI_ENGINE_IMAGE_PREFIXES[engine].some((prefix) => image.startsWith(prefix));
}

/** `keep` of an image prune: only built-in AI engine images can be named, at most 200 of them. */
export function parseKeepImages(value: unknown): string[] {
	const keep = typeof value === 'object' && value !== null ? (value as { keep?: unknown }).keep : undefined;
	if (keep === undefined) return [];
	if (!Array.isArray(keep) || keep.length > 200) throw new ValidationError('keep must be an array of at most 200 images');
	const prefixes = Object.values(AI_ENGINE_IMAGE_PREFIXES).flat();
	return keep.map((image) => {
		if (typeof image !== 'string' || image.length > 300 || /\s/.test(image) || !prefixes.some((prefix) => image.startsWith(prefix)))
			throw new ValidationError('keep may only name AI engine images');
		return image;
	});
}

/** The image the helper runs for a broker profile. */
export function brokerImage(broker: WorkloadBroker): string {
	return BROKER_ENGINES[broker.engine].image(broker.version);
}

/** `mq-<hex>`: DNS alias on the workload's org network; same derivation as the contract. */
export function brokerAlias(id: string): string {
	return `mq-${id.replace(/^mq_/, '').toLowerCase().replace(/[^a-z0-9-]/g, '')}`;
}

export function parseBroker(value: unknown, label = 'workload.broker'): WorkloadBroker {
	const record = assertRecord(value, label);
	const engine = record.engine;
	if (typeof engine !== 'string' || !Object.hasOwn(BROKER_ENGINES, engine))
		throw new ValidationError(`${label}.engine must be one of ${Object.keys(BROKER_ENGINES).join(', ')}`);
	const info = BROKER_ENGINES[engine as BrokerEngine];
	const version = record.version;
	if (typeof version !== 'string' || !(info.versions as readonly string[]).includes(version))
		throw new ValidationError(`${label}.version must be one of ${info.versions.join(', ')}`);
	for (const key of Object.keys(record)) {
		if (key !== 'engine' && key !== 'version' && key !== 'storageMb')
			throw new ValidationError(`${label}.${key} is not supported`);
	}
	const storageMb = assertInteger(record.storageMb, `${label}.storageMb`, 256, 1_048_576);
	return { engine: engine as BrokerEngine, version, storageMb };
}

/** `mq_` ids only. */
export function assertBrokerId(value: unknown, label = 'broker id'): string {
	const id = assertId(value, label);
	if (!id.startsWith(BROKER_ID_PREFIX) || id.length === BROKER_ID_PREFIX.length)
		throw new ValidationError(`${label} must start with "${BROKER_ID_PREFIX}"`);
	return id;
}

/** A managed-service id (`db_`, `st_` or `mq_`): the only ids whose data dir `purge` may delete. */
export function assertManagedId(value: unknown, label = 'managed id'): string {
	const id = assertId(value, label);
	for (const prefix of [DATABASE_ID_PREFIX, STORAGE_ID_PREFIX, BROKER_ID_PREFIX, AI_SERVER_ID_PREFIX, REGISTRY_ID_PREFIX, KUBERNETES_ID_PREFIX, CLOUD_SHELL_ID_PREFIX]) {
		if (id.startsWith(prefix) && id.length > prefix.length) return id;
	}
	throw new ValidationError(
		`${label} must start with "${DATABASE_ID_PREFIX}", "${STORAGE_ID_PREFIX}" or "${BROKER_ID_PREFIX}"`,
	);
}

export interface WorkloadActivation {
	workloadId: string;
	activationVersion: string;
	env: Record<string, string>;
	files: Record<string, string>;
	/** Containers only (docs/REGISTRY.md R2): credentials written to the workload's auth file. */
	registryAuth?: RegistryAuthEntry[];
	/** The workload's short-lived JWT (IAM.md I18); written to its 0400 identity file. */
	identity?: WorkloadIdentityActivation;
}

export interface WorkloadIdentityActivation {
	token: string;
}

export interface RegistryAuthEntry {
	registry: string;
	username: string;
	password: string;
}

const MAX_REGISTRY_AUTH_ENTRIES = 8;
/** A registry host with an optional port; Docker Hub arrives as `docker.io`. */
const REGISTRY_HOST_PATTERN = /^(?:localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*)(?::[0-9]{1,5})?$/;

/** Validate the registry credentials of an activation; only container workloads may carry them. */
export function parseRegistryAuth(value: unknown, workload?: WorkloadDesired): RegistryAuthEntry[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new ValidationError('activation.registryAuth must be an array');
	if (value.length > MAX_REGISTRY_AUTH_ENTRIES)
		throw new ValidationError(`activation.registryAuth holds at most ${MAX_REGISTRY_AUTH_ENTRIES} entries`);
	if (workload && workload.runtime !== 'container')
		throw new ValidationError('activation.registryAuth is only for container workloads');
	const seen = new Set<string>();
	return value.map((raw, index) => {
		const record = assertRecord(raw, `activation.registryAuth[${index}]`);
		const registry = assertString(record.registry, `activation.registryAuth[${index}].registry`, { max: 253 });
		if (!REGISTRY_HOST_PATTERN.test(registry))
			throw new ValidationError(`activation.registryAuth[${index}].registry is not a registry host`);
		if (seen.has(registry)) throw new ValidationError(`activation.registryAuth repeats ${registry}`);
		seen.add(registry);
		const username = assertString(record.username, `activation.registryAuth[${index}].username`, { max: 256 });
		// `user:password` is base64-encoded; a colon in the username would split it wrongly.
		if (username.includes(':')) throw new ValidationError(`activation.registryAuth[${index}].username contains ":"`);
		const password = assertString(record.password, `activation.registryAuth[${index}].password`, { max: 4096 });
		return { registry, username, password };
	});
}

/** `containers-auth.json(5)`: one `auths` entry per registry, `auth` = base64(`user:password`). */
export function renderRegistryAuthFile(entries: readonly RegistryAuthEntry[]): string {
	const auths: Record<string, { auth: string }> = {};
	for (const entry of entries)
		auths[entry.registry] = { auth: Buffer.from(`${entry.username}:${entry.password}`).toString('base64') };
	return `${JSON.stringify({ auths }, null, 2)}\n`;
}

export function assertRecord(value: unknown, label: string): Record<string, unknown> {
	if (typeof value !== 'object' || value === null || Array.isArray(value))
		throw new ValidationError(`${label} must be an object`);
	return value as Record<string, unknown>;
}

export function assertString(
	value: unknown,
	label: string,
	options: { min?: number; max?: number } = {},
): string {
	if (typeof value !== 'string') throw new ValidationError(`${label} must be a string`);
	const min = options.min ?? 1;
	const max = options.max ?? 4096;
	if (value.length < min) throw new ValidationError(`${label} must be at least ${min} characters`);
	if (value.length > max) throw new ValidationError(`${label} must be at most ${max} characters`);
	if (value.includes('\0')) throw new ValidationError(`${label} contains a NUL byte`);
	return value;
}

export function assertId(value: unknown, label = 'id'): string {
	const id = assertString(value, label, { max: MAX_ID_LENGTH });
	if (!ID_PATTERN.test(id)) throw new ValidationError(`${label} must match ${ID_PATTERN}`);
	return id;
}

export function assertSlug(value: unknown, label = 'projectSlug'): string {
	const slug = assertString(value, label, { max: 100 });
	if (!SLUG_PATTERN.test(slug)) throw new ValidationError(`${label} must match ${SLUG_PATTERN}`);
	return slug;
}

/** Network names are helper-owned: an org network or the legacy shared one, nothing else. */
export function assertNetworkName(value: unknown, label = 'networkName'): string {
	const name = assertString(value, label, { max: 100 });
	if (!NETWORK_NAME_PATTERN.test(name))
		throw new ValidationError(`${label} must be "yoal-workloads" or "yoal-org-<id>"`);
	return name;
}

export function assertSha256(value: unknown, label = 'sha256'): string {
	if (typeof value !== 'string' || !SHA256_PATTERN.test(value))
		throw new ValidationError(`${label} must be a lowercase SHA-256 hex digest`);
	return value;
}

export function assertEnvName(value: unknown, label = 'environment variable name'): string {
	if (typeof value !== 'string' || !ENV_NAME_PATTERN.test(value) || value.length > 128)
		throw new ValidationError(`${label} must match ${ENV_NAME_PATTERN}`);
	return value;
}

export function assertSecretName(value: unknown, label = 'secret name'): string {
	if (typeof value !== 'string' || !SECRET_NAME_PATTERN.test(value) || value.length > 128)
		throw new ValidationError(`${label} must match ${SECRET_NAME_PATTERN}`);
	return value;
}

/** A Durable Object unique key or KV namespace id: a stable `[A-Za-z0-9._-]` token. */
export function assertFunctionKey(value: unknown, label: string): string {
	if (typeof value !== 'string' || !FUNCTION_UNIQUE_KEY_PATTERN.test(value))
		throw new ValidationError(`${label} must match ${FUNCTION_UNIQUE_KEY_PATTERN}`);
	return value;
}

/** The activation env prefix of an attached database (`DATABASE` → `DATABASE_POOL_HOST`, …). */
export function assertFunctionEnvPrefix(value: unknown, label: string): string {
	if (typeof value !== 'string' || !FUNCTION_ENV_PREFIX_PATTERN.test(value))
		throw new ValidationError(`${label} must match ${FUNCTION_ENV_PREFIX_PATTERN}`);
	return value;
}

/** A positive integer within the inclusive range. */
export function assertInteger(value: unknown, label: string, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max)
		throw new ValidationError(`${label} must be an integer between ${min} and ${max}`);
	return value;
}

export function assertPort(value: unknown, label = 'port'): number {
	return assertInteger(value, label, 1, 65535);
}

export function assertMemoryMb(value: unknown, label = 'memoryMb'): number {
	return assertInteger(value, label, 32, 65_536);
}

export function assertCpus(value: unknown, label = 'cpus'): number {
	if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 64)
		throw new ValidationError(`${label} must be a number between 0 and 64`);
	return value;
}

export function assertCpuWeight(value: unknown, label = 'cpuWeight'): number {
	return assertInteger(value, label, 1, 10_000);
}

/**
 * A path the helper itself joins under a root-owned directory. Rejects absolute paths, `..`,
 * separators, control characters and anything that could escape a unit/env directory.
 */
export function assertRelativePath(value: unknown, label = 'relative path'): string {
	const path = assertString(value, label, { max: 1024 });
	if (path.startsWith('/')) throw new ValidationError(`${label} must be relative`);
	if (path.includes('\\')) throw new ValidationError(`${label} must not contain backslashes`);
	if (path.includes('..')) throw new ValidationError(`${label} must not contain ".."`);
	for (const segment of path.split('/')) {
		if (segment === '') throw new ValidationError(`${label} must not contain empty segments`);
	}
	if (!/^[A-Za-z0-9._/-]+$/.test(path))
		throw new ValidationError(`${label} contains unsupported characters`);
	return path;
}

/** Absolute host path used for unit/env directories. No whitespace or control characters. */
export function assertAbsolutePath(value: unknown, label = 'path'): string {
	const path = assertString(value, label, { max: 4096 });
	if (!path.startsWith('/')) throw new ValidationError(`${label} must be absolute`);
	if (!/^[A-Za-z0-9._/@+-]+$/.test(path))
		throw new ValidationError(`${label} contains whitespace or unsupported characters`);
	return path;
}

/** Health paths must be HTTP paths; control characters and backslashes are refused. */
export function assertHealthPath(value: unknown, label = 'healthPath'): string {
	const path = assertString(value, label, { max: 512 });
	if (!path.startsWith('/')) throw new ValidationError(`${label} must start with "/"`);
	if (/[\s\\#\0]/.test(path)) throw new ValidationError(`${label} contains whitespace or unsupported characters`);
	return path;
}

/** A fixed argv. Control characters are refused because they cannot appear in a unit safely. */
export function assertCommand(value: unknown, label = 'command'): string[] {
	if (!Array.isArray(value) || value.length === 0 || value.length > MAX_COMMAND_ARGS)
		throw new ValidationError(`${label} must be a non-empty array of at most ${MAX_COMMAND_ARGS} strings`);
	return value.map((entry, index) => {
		const arg = assertString(entry, `${label}[${index}]`, { max: MAX_COMMAND_ARG });
		if (/[\r\n\0]/.test(arg)) throw new ValidationError(`${label}[${index}] must not contain newlines`);
		// Tabs and other C0 controls have no safe unit representation.
		for (const char of arg) {
			const code = char.codePointAt(0) ?? 0;
			if (code < 0x20 || code === 0x7f)
				throw new ValidationError(`${label}[${index}] must not contain control characters`);
		}
		return arg;
	});
}

/**
 * OCI image reference: lowercase repository, optional registry with port, optional tag, optional
 * digest. Upper case, whitespace, shell metacharacters and `..` are rejected.
 */
export function assertImage(value: unknown, label = 'image'): string {
	const image = assertString(value, label, { max: 512 });
	if (!/^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]+)?\/)?(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/.test(image))
		throw new ValidationError(`${label} is not a valid OCI image reference`);
	if (image.includes('..') || image.includes('//'))
		throw new ValidationError(`${label} contains an unsafe path fragment`);
	for (const segment of image.split('@')[0]!.split('/')) {
		if (segment === '' || segment === '.' || segment === '..')
			throw new ValidationError(`${label} contains an unsafe path fragment`);
	}
	return image;
}

function parseEnvRecord(value: unknown, label: string): Record<string, string> {
	const record = value === undefined ? {} : assertRecord(value, label);
	const env: Record<string, string> = {};
	for (const [key, raw] of Object.entries(record)) {
		assertEnvName(key, `${label} key`);
		// Empty is a real value (`RUSTFS_OBS_LOG_DIRECTORY=` overrides an image default).
		const value = assertString(raw, `${label}.${key}`, { min: 0, max: MAX_ENV_VALUE });
		env[key] = value;
	}
	return env;
}

function parseSecrets(value: unknown): SecretRef[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > MAX_SECRETS)
		throw new ValidationError(`secrets must be an array of at most ${MAX_SECRETS} entries`);
	const seen = new Set<string>();
	return value.map((entry, index) => {
		const record = assertRecord(entry, `secrets[${index}]`);
		const name = assertSecretName(record.name, `secrets[${index}].name`);
		if (seen.has(name)) throw new ValidationError(`Duplicate secret ${name}`);
		seen.add(name);
		const delivery = record.delivery ?? 'env';
		if (delivery !== 'env' && delivery !== 'file')
			throw new ValidationError(`secrets[${index}].delivery must be "env" or "file"`);
		const ref: SecretRef = { name, delivery };
		if (record.version !== undefined) ref.version = assertInteger(record.version, `secrets[${index}].version`, 1, 2 ** 31 - 1);
		return ref;
	});
}

/** App-volume mounts from desired state. The host path is derived by the helper, never accepted. */
export function parseWorkloadVolumes(value: unknown): WorkloadVolumeMount[] {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > 20)
		throw new ValidationError('workload.volumes must be an array of at most 20 mounts');
	const out: WorkloadVolumeMount[] = [];
	const ids = new Set<string>();
	const mounts = new Set<string>();
	for (const [index, entry] of value.entries()) {
		const record = assertRecord(entry, `workload.volumes[${index}]`);
		const id = assertId(record.id, `workload.volumes[${index}].id`);
		if (ids.has(id)) throw new ValidationError(`Duplicate app volume ${id}`);
		ids.add(id);
		const mountPath = assertString(record.mountPath, `workload.volumes[${index}].mountPath`, {
			max: 200,
		});
		const problem = volumePathProblem(mountPath);
		if (problem) throw new ValidationError(`App volume ${id}: ${problem}`);
		if (mounts.has(mountPath))
			throw new ValidationError(`Two app volumes cannot mount at the same path: ${mountPath}`);
		mounts.add(mountPath);
		if (record.readOnly !== undefined && typeof record.readOnly !== 'boolean')
			throw new ValidationError(`workload.volumes[${index}].readOnly must be a boolean`);
		const backing = record.backing ?? 'state_dir';
		if (backing !== 'node_volume' && backing !== 'state_dir')
			throw new ValidationError(`workload.volumes[${index}].backing must be "node_volume" or "state_dir"`);
		let nodeVolumeId: string | undefined;
		if (backing === 'node_volume') {
			nodeVolumeId = assertId(
				record.nodeVolumeId,
				`workload.volumes[${index}].nodeVolumeId`,
			);
		} else if (record.nodeVolumeId !== undefined) {
			throw new ValidationError('A state-dir app volume cannot name a node volume');
		}
		out.push({
			id,
			mountPath,
			readOnly: record.readOnly === true,
			backing,
			...(nodeVolumeId ? { nodeVolumeId } : {}),
		});
	}
	return out;
}

/**
 * The resolved function spec (docs/FUNCTIONS.md §4, FN8). The helper mirrors the contract shape
 * without importing it and keeps the wire strictly data: paths are relative to the release and
 * checked for traversal, nothing here becomes a shell fragment or an arbitrary unit directive.
 */
export function parseWorkloadFunction(value: unknown, label = 'workload.function'): WorkloadFunction {
	const record = assertRecord(value, label);
	const main = assertRelativePath(record.main, `${label}.main`);

	if (!Array.isArray(record.modules) || record.modules.length < 1 || record.modules.length > MAX_FUNCTION_MODULES)
		throw new ValidationError(`${label}.modules must be an array of 1–${MAX_FUNCTION_MODULES} modules`);
	const modules: WorkloadFunctionModule[] = [];
	const names = new Set<string>();
	for (const [index, entry] of record.modules.entries()) {
		const moduleLabel = `${label}.modules[${index}]`;
		const module = assertRecord(entry, moduleLabel);
		const name = assertRelativePath(module.name, `${moduleLabel}.name`);
		if (names.has(name)) throw new ValidationError(`${label}.modules lists ${name} twice`);
		names.add(name);
		const type = module.type;
		if (typeof type !== 'string' || !(FUNCTION_MODULE_TYPES as readonly string[]).includes(type))
			throw new ValidationError(`${moduleLabel}.type must be one of ${FUNCTION_MODULE_TYPES.join(', ')}`);
		modules.push({ name, type: type as FunctionModuleType, sha256: assertSha256(module.sha256, `${moduleLabel}.sha256`) });
	}
	if (!names.has(main))
		throw new ValidationError(`${label}.main must name one of the modules (${main})`);

	const compatibilityDate = assertString(record.compatibilityDate, `${label}.compatibilityDate`, {
		max: 10,
	});
	if (!COMPATIBILITY_DATE_PATTERN.test(compatibilityDate))
		throw new ValidationError(`${label}.compatibilityDate must match YYYY-MM-DD`);

	const rawFlags = record.compatibilityFlags === undefined ? [] : record.compatibilityFlags;
	if (!Array.isArray(rawFlags) || rawFlags.length > MAX_FUNCTION_FLAGS)
		throw new ValidationError(`${label}.compatibilityFlags must be an array of at most ${MAX_FUNCTION_FLAGS} flags`);
	const compatibilityFlags = rawFlags.map((flag, index) => {
		const flagLabel = `${label}.compatibilityFlags[${index}]`;
		const text = assertString(flag, flagLabel, { max: 64 });
		if (!COMPATIBILITY_FLAG_PATTERN.test(text))
			throw new ValidationError(`${flagLabel} must match ${COMPATIBILITY_FLAG_PATTERN}`);
		return text;
	});

	const rawBindings = record.bindings === undefined ? [] : record.bindings;
	if (!Array.isArray(rawBindings) || rawBindings.length > MAX_FUNCTION_BINDINGS)
		throw new ValidationError(`${label}.bindings must be an array of at most ${MAX_FUNCTION_BINDINGS} bindings`);
	const bindings: WorkloadFunctionBinding[] = [];
	const bindingNames = new Set<string>();
	for (const [index, entry] of rawBindings.entries()) {
		const bindingLabel = `${label}.bindings[${index}]`;
		const binding = assertRecord(entry, bindingLabel);
		// The binding name must be a JavaScript identifier and an environment variable name.
		const name = assertEnvName(binding.name, `${bindingLabel}.name`);
		if (name.length > 64) throw new ValidationError(`${bindingLabel}.name must be at most 64 characters`);
		if (bindingNames.has(name)) throw new ValidationError(`${label}.bindings lists ${name} twice`);
		bindingNames.add(name);
		const type = binding.type;
		if (typeof type !== 'string' || !(FUNCTION_BINDING_TYPES as readonly string[]).includes(type))
			throw new ValidationError(`${bindingLabel}.type must be one of ${FUNCTION_BINDING_TYPES.join(', ')}`);
		// A `secret` binding may name another environment variable. Everything else on the
		// binding (values, upstreams, project slugs) is resolved by the agent and ignored here.
		if (binding.secret !== undefined) assertEnvName(binding.secret, `${bindingLabel}.secret`);
		const parsed: WorkloadFunctionBinding = { name, type: type as FunctionBindingType };
		switch (parsed.type) {
			case 'durable_object':
				// Only the identity of the namespace travels to the unit; values never do.
				parsed.className = assertString(binding.className, `${bindingLabel}.className`, { max: 128 });
				parsed.uniqueKey = assertFunctionKey(binding.uniqueKey, `${bindingLabel}.uniqueKey`);
				break;
			case 'hyperdrive':
			case 'r2':
				parsed.envPrefix = assertFunctionEnvPrefix(binding.envPrefix, `${bindingLabel}.envPrefix`);
				break;
			case 'kv':
			case 'd1':
				parsed.namespaceId = assertFunctionKey(binding.namespaceId, `${bindingLabel}.namespaceId`);
				break;
			case 'queue':
				// D112: queues live on a managed broker; only the attachment prefix reaches the unit.
				// A pre-D112 spec has none, and the agent refuses to render it before it gets here.
				if (binding.envPrefix !== undefined)
					parsed.envPrefix = assertFunctionEnvPrefix(binding.envPrefix, `${bindingLabel}.envPrefix`);
				break;
			default:
				break;
		}
		bindings.push(parsed);
	}

	if (record.triggers !== undefined && (typeof record.triggers !== 'object' || record.triggers === null || Array.isArray(record.triggers)))
		throw new ValidationError(`${label}.triggers must be an object`);
	const triggers = record.triggers === undefined ? {} : (record.triggers as Record<string, unknown>);
	const rawCrons = triggers.crons === undefined ? [] : triggers.crons;
	if (!Array.isArray(rawCrons) || rawCrons.length > MAX_FUNCTION_CRONS)
		throw new ValidationError(`${label}.triggers.crons must be an array of at most ${MAX_FUNCTION_CRONS} entries`);
	const crons = rawCrons.map((cron, index) =>
		assertString(cron, `${label}.triggers.crons[${index}]`, { max: 120 }),
	);

	let assets: WorkloadFunction['assets'] = null;
	if (record.assets !== undefined && record.assets !== null) {
		const assetsRecord = assertRecord(record.assets, `${label}.assets`);
		// `assertRelativePath` refuses '', absolute paths, `..` and empty segments.
		const directory = assertRelativePath(assetsRecord.directory, `${label}.assets.directory`);
		const rawGlobs = assetsRecord.runWorkerFirst === undefined ? [] : assetsRecord.runWorkerFirst;
		if (!Array.isArray(rawGlobs) || rawGlobs.length > MAX_FUNCTION_ASSET_GLOBS)
			throw new ValidationError(
				`${label}.assets.runWorkerFirst must be an array of at most ${MAX_FUNCTION_ASSET_GLOBS} globs`,
			);
		const runWorkerFirst = rawGlobs.map((glob, index) => {
			const globLabel = `${label}.assets.runWorkerFirst[${index}]`;
			const text = assertString(glob, globLabel, { min: 0, max: 256 });
			if (CONTROL_CHARACTER_PATTERN.test(text))
				throw new ValidationError(`${globLabel} must not contain control characters`);
			return text;
		});
		assets = { directory, runWorkerFirst };
	}

	const idleStopSeconds =
		record.idleStopSeconds === undefined
			? 300
			: assertInteger(record.idleStopSeconds, `${label}.idleStopSeconds`, 0, 86_400);

	const workerdVersion = assertString(record.workerdVersion, `${label}.workerdVersion`, { max: 64 });
	if (!WORKERD_VERSION_PATTERN.test(workerdVersion))
		throw new ValidationError(`${label}.workerdVersion must match <major>.<minor>.<patch>`);

	return {
		main,
		modules,
		compatibilityDate,
		compatibilityFlags,
		bindings,
		triggers: { crons },
		assets,
		idleStopSeconds,
		workerdVersion,
	};
}

/** Validate the fixed workload half of `POST /v1/workloads`. */
/** Compose block from desired state. Every image and argv is validated before it reaches a unit. */
export function parseWorkloadCompose(value: unknown): WorkloadCompose {
	const record = assertRecord(value, 'workload.compose');
	const rawVolumes = record.volumes === undefined ? [] : record.volumes;
	if (!Array.isArray(rawVolumes) || rawVolumes.length > 20)
		throw new ValidationError('workload.compose.volumes must be an array of at most 20 entries');
	const volumes = rawVolumes.map((entry, index) => {
		const volume = assertRecord(entry, `workload.compose.volumes[${index}]`);
		const name = assertString(volume.name, `workload.compose.volumes[${index}].name`, { max: 63 });
		if (!/^[a-z0-9][a-z0-9_-]*$/.test(name))
			throw new ValidationError(`workload.compose.volumes[${index}].name is not a valid volume name`);
		return { name };
	});
	const declaredVolumes = new Set(volumes.map((volume) => volume.name));

	if (!Array.isArray(record.services) || record.services.length === 0 || record.services.length > 20)
		throw new ValidationError('workload.compose.services must contain 1–20 services');
	const names = new Set<string>();
	const services = record.services.map((entry, index) => {
		const service = assertRecord(entry, `workload.compose.services[${index}]`);
		const name = assertString(service.name, `workload.compose.services[${index}].name`, { max: 40 });
		if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name))
			throw new ValidationError(`workload.compose.services[${index}].name is not a valid service name`);
		if (names.has(name)) throw new ValidationError(`Duplicate compose service ${name}`);
		names.add(name);
		const image = assertImage(service.image, `workload.compose.services[${index}].image`);
		const command = service.command === undefined ? undefined : assertCommand(service.command, `workload.compose.services[${index}].command`);
		const env = parseEnvRecord(service.env, `workload.compose.services[${index}].env`);
		const secrets = service.secrets === undefined ? [] : service.secrets;
		if (!Array.isArray(secrets) || secrets.length > 64)
			throw new ValidationError(`workload.compose.services[${index}].secrets must be an array`);
		const secretNames = secrets.map((secret, secretIndex) => assertSecretName(secret, `workload.compose.services[${index}].secrets[${secretIndex}]`));
		if (new Set(secretNames).size !== secretNames.length)
			throw new ValidationError(`workload.compose.services[${index}].secrets contains duplicates`);
		for (const secret of secretNames)
			if (Object.hasOwn(env, secret)) throw new ValidationError(`${secret} is both a plain env and a secret in ${name}`);
		const ports = service.ports === undefined ? [] : service.ports;
		if (!Array.isArray(ports) || ports.length > 16)
			throw new ValidationError(`workload.compose.services[${index}].ports must be an array`);
		const parsedPorts = ports.map((port, portIndex) => assertPort(port, `workload.compose.services[${index}].ports[${portIndex}]`));
		if (new Set(parsedPorts).size !== parsedPorts.length)
			throw new ValidationError(`workload.compose.services[${index}].ports contains duplicates`);
		const dependsOn = service.dependsOn === undefined ? [] : service.dependsOn;
		if (!Array.isArray(dependsOn) || dependsOn.length > 20)
			throw new ValidationError(`workload.compose.services[${index}].dependsOn must be an array`);
		const dependencies = dependsOn.map((dependency, dependencyIndex) =>
			assertString(dependency, `workload.compose.services[${index}].dependsOn[${dependencyIndex}]`, { max: 40 }),
		);
		const rawServiceVolumes = service.volumes === undefined ? [] : service.volumes;
		if (!Array.isArray(rawServiceVolumes) || rawServiceVolumes.length > 20)
			throw new ValidationError(`workload.compose.services[${index}].volumes must be an array`);
		const serviceVolumes = rawServiceVolumes.map((volumeEntry, volumeIndex) => {
			const volume = assertRecord(volumeEntry, `workload.compose.services[${index}].volumes[${volumeIndex}]`);
			const volumeName = assertString(volume.name, `workload.compose.services[${index}].volumes[${volumeIndex}].name`, { max: 63 });
			if (!declaredVolumes.has(volumeName))
				throw new ValidationError(`Compose service ${name} mounts undeclared volume ${volumeName}`);
			const mountPath = assertString(
				volume.mountPath,
				`workload.compose.services[${index}].volumes[${volumeIndex}].mountPath`,
				{ max: 200 },
			);
			if (!mountPath.startsWith('/')) throw new ValidationError('A compose volume mount path must be absolute');
			if (volume.readOnly !== undefined && typeof volume.readOnly !== 'boolean')
				throw new ValidationError(`workload.compose.services[${index}].volumes[${volumeIndex}].readOnly must be a boolean`);
			return { name: volumeName, mountPath, readOnly: volume.readOnly === true };
		});
		const memoryMb = service.memoryMb === undefined ? 256 : assertMemoryMb(service.memoryMb, `workload.compose.services[${index}].memoryMb`);
		const cpus = service.cpus === undefined ? 1 : assertCpus(service.cpus, `workload.compose.services[${index}].cpus`);
		return {
			name,
			image,
			...(command ? { command } : {}),
			env,
			secrets: secretNames,
			ports: parsedPorts,
			dependsOn: dependencies,
			volumes: serviceVolumes,
			memoryMb,
			cpus,
		};
	});
	for (const service of services)
		for (const dependency of service.dependsOn) {
			if (dependency === service.name) throw new ValidationError(`Compose service ${service.name} cannot depend on itself`);
			if (!names.has(dependency)) throw new ValidationError(`Compose service ${service.name} depends on unknown service ${dependency}`);
		}

	const rawRoutes = record.routes === undefined ? [] : record.routes;
	if (!Array.isArray(rawRoutes) || rawRoutes.length > 20)
		throw new ValidationError('workload.compose.routes must be an array of at most 20 entries');
	const routes = rawRoutes.map((entry, index) => {
		const route = assertRecord(entry, `workload.compose.routes[${index}]`);
		const service = assertString(route.service, `workload.compose.routes[${index}].service`, { max: 40 });
		const target = services.find((candidate) => candidate.name === service);
		if (!target) throw new ValidationError(`workload.compose.routes[${index}] names unknown service ${service}`);
		const port = assertPort(route.port, `workload.compose.routes[${index}].port`);
		if (!target.ports.includes(port))
			throw new ValidationError(`Compose service ${service} does not declare port ${port}`);
		const healthPath = route.healthPath === undefined ? '/' : assertHealthPath(route.healthPath, `workload.compose.routes[${index}].healthPath`);
		if (route.host !== undefined) assertString(route.host, `workload.compose.routes[${index}].host`, { max: 253 });
		if (route.primary !== undefined && typeof route.primary !== 'boolean')
			throw new ValidationError(`workload.compose.routes[${index}].primary must be a boolean`);
		const hostPort = route.hostPort === undefined ? undefined : assertPort(route.hostPort, `workload.compose.routes[${index}].hostPort`);
		return {
			service,
			port,
			...(route.host !== undefined ? { host: route.host as string } : {}),
			healthPath,
			primary: route.primary === true,
			...(hostPort ? { hostPort } : {}),
		};
	});
	if (routes.filter((route) => route.primary).length > 1)
		throw new ValidationError('Only one compose route can be primary');
	return { volumes, services, routes };
}

export function parseWorkload(value: unknown): WorkloadDesired {
	const record = assertRecord(value, 'workload');
	const runtime = record.runtime as WorkloadRuntime;
	if (!(WORKLOAD_RUNTIMES as readonly string[]).includes(runtime))
		throw new ValidationError(
			`workload.runtime must be one of ${WORKLOAD_RUNTIMES.map((entry) => `"${entry}"`).join(', ')}`,
		);
	if (runtime !== 'function' && record.function !== undefined)
		throw new ValidationError('Only function workloads may set workload.function');
	const status = record.status ?? 'pending';
	if (!WORKLOAD_STATUSES.includes(status as WorkloadStatus))
		throw new ValidationError(`workload.status must be one of ${WORKLOAD_STATUSES.join(', ')}`);

	const release = record.release === null || record.release === undefined
		? null
		: assertSha256(record.release, 'workload.release');
	const command = record.command === undefined ? undefined : assertCommand(record.command, 'workload.command');
	const image = record.image === undefined ? undefined : assertImage(record.image, 'workload.image');

	if (runtime === 'process') {
		if (image) throw new ValidationError('Process workloads cannot set an image');
		if (!release)
			throw new ValidationError('Process workloads need a release (release must be a SHA-256)');
	}
	if (runtime === 'container') {
		if (command) throw new ValidationError('Container workloads cannot set a command');
		if (!image)
			throw new ValidationError(
				'Container workloads need an image; the control plane must include workload.image',
			);
	}
	let workloadCompose: WorkloadCompose | undefined;
	if (runtime === 'compose') {
		if (record.compose === undefined) throw new ValidationError('Compose workloads need workload.compose');
		workloadCompose = parseWorkloadCompose(record.compose);
		// Services carry their own images and commands; the workload-level fields would be ignored
		// or, worse, silently shadow one service's setting.
		for (const key of ['image', 'command', 'database', 'objectStorage', 'broker', 'aiServer', 'kubernetes', 'registry', 'runner', 'pooler', 'volumeId'] as const)
			if (record[key] !== undefined) throw new ValidationError(`Compose workloads cannot set workload.${key}`);
		if (record.socketActivation === true)
			throw new ValidationError('Compose services are containers; socket activation is for process apps');
		if (workloadCompose.routes.length === 0 && record.ingress !== 'none')
			throw new ValidationError('A compose stack with no routes must be a worker (ingress "none")');
	}
	let workloadFunction: WorkloadFunction | undefined;
	if (runtime === 'function') {
		if (!release)
			throw new ValidationError('Function workloads need a release (release must be a SHA-256)');
		if (record.function === undefined)
			throw new ValidationError('Function workloads need workload.function');
		workloadFunction = parseWorkloadFunction(record.function);
		if (record.socketActivation !== true)
			throw new ValidationError('Function workloads must use socket activation');
		// Functions are HTTP-only and run the pinned binary, never an image or a command.
		if (record.ingress !== undefined)
			throw new ValidationError('Function workloads must have HTTP ingress; workload.ingress must be omitted');
		for (const key of ['image', 'command', 'database', 'objectStorage', 'broker', 'aiServer', 'kubernetes', 'runner', 'pooler', 'volumeId'] as const) {
			if (record[key] !== undefined)
				throw new ValidationError(`Function workloads cannot set workload.${key}`);
		}
		if (record.dataSizeMb !== undefined && record.dataSizeMb !== null)
			throw new ValidationError('Function workloads cannot keep a data directory');
		if (record.volumes !== undefined)
			throw new ValidationError('Function workloads cannot mount app volumes');
	}

	const database = record.database === undefined ? undefined : parseDatabase(record.database);
	const objectStorage =
		record.objectStorage === undefined ? undefined : parseObjectStorage(record.objectStorage);
	if (database && objectStorage)
		throw new ValidationError('A workload cannot have both a database and an objectStorage profile');
	const broker = record.broker === undefined ? undefined : parseBroker(record.broker);
	if (broker && (database || objectStorage))
		throw new ValidationError('A workload cannot have a broker profile together with another managed profile');
	const aiServer = record.aiServer === undefined ? undefined : parseAiServer(record.aiServer);
	if (aiServer && (database || objectStorage || broker))
		throw new ValidationError('A workload cannot have an aiServer profile together with another managed profile');
	let registry: WorkloadRegistry | undefined;
	try {
		registry = record.registry === undefined ? undefined : parseRegistryProfile(record.registry);
	} catch (error) {
		if (error instanceof RegistryValidationError) throw new ValidationError(error.message);
		throw error;
	}
	if (registry && (database || objectStorage || broker || aiServer))
		throw new ValidationError('A workload cannot have a registry profile together with another managed profile');
	const kubernetes = record.kubernetes === undefined ? undefined : parseKubernetes(record.kubernetes);
	if (kubernetes && (database || objectStorage || broker || aiServer || registry))
		throw new ValidationError('A workload cannot have a kubernetes profile together with another managed profile');
	const id = assertId(record.id, 'workload.id');
	const orgId = record.orgId === undefined ? undefined : assertId(record.orgId, 'workload.orgId');
	const networkName =
		record.networkName === undefined ? undefined : assertNetworkName(record.networkName, 'workload.networkName');
	if (orgId && networkName && networkName !== orgNetworkName(orgId))
		throw new ValidationError('workload.networkName must match the network derived from workload.orgId');
	const secrets = parseSecrets(record.secrets);
	if (objectStorage) {
		if (runtime !== 'container') throw new ValidationError('Storage workloads must use the container runtime');
		const tag = STORAGE_ENGINES[objectStorage.engine].tag(objectStorage.version);
		const pinned = storageImage(objectStorage);
		if (image !== tag && image !== pinned)
			throw new ValidationError(`workload.image must be ${tag} for ${objectStorage.engine} ${objectStorage.version}`);
		assertStorageId(id, 'workload.id');
		if (secrets.some((secret) => secret.delivery === 'file'))
			throw new ValidationError('Storage workloads cannot mount file secrets');
	} else if (id.startsWith(STORAGE_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${STORAGE_ID_PREFIX}" is reserved for object storage`);
	}
	if (database) {
		if (runtime !== 'container') throw new ValidationError('Database workloads must use the container runtime');
		const expected = databaseImage(database);
		if (image !== expected)
			throw new ValidationError(`workload.image must be ${expected} for ${database.engine} ${database.version}`);
		assertDatabaseId(id, 'workload.id');
		if (secrets.some((secret) => secret.delivery === 'file'))
			throw new ValidationError('Database workloads cannot mount file secrets');
		// A replica id and the replica profile always come together, so a primary can never be
		// rendered as a standby (or the reverse) by a mislabelled request.
		if (Boolean(database.replica) !== id.startsWith(DATABASE_REPLICA_ID_PREFIX))
			throw new ValidationError(
				database.replica
					? `Replica workloads need an id starting with "${DATABASE_REPLICA_ID_PREFIX}"`
					: `workload.id prefix "${DATABASE_REPLICA_ID_PREFIX}" is reserved for database replicas`,
			);
	} else if (id.startsWith(DATABASE_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${DATABASE_ID_PREFIX}" is reserved for databases`);
	}
	if (broker) {
		if (runtime !== 'container') throw new ValidationError('Broker workloads must use the container runtime');
		const expected = brokerImage(broker);
		if (image !== expected)
			throw new ValidationError(`workload.image must be ${expected} for ${broker.engine} ${broker.version}`);
		assertBrokerId(id, 'workload.id');
		if (secrets.some((secret) => secret.delivery === 'file'))
			throw new ValidationError('Broker workloads cannot mount file secrets');
	} else if (id.startsWith(BROKER_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${BROKER_ID_PREFIX}" is reserved for queue brokers`);
	}
	if (aiServer) {
		if (runtime !== 'container') throw new ValidationError('AI server workloads must use the container runtime');
		if (!image || !isAllowedAiImage(aiServer.engine, image))
			throw new ValidationError(`workload.image "${image ?? ''}" is not allowed for AI engine "${aiServer.engine}"`);
		assertAiServerId(id, 'workload.id');
		if (secrets.some((secret) => secret.delivery === 'file'))
			throw new ValidationError('AI server workloads cannot mount file secrets');
	} else if (id.startsWith(AI_SERVER_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${AI_SERVER_ID_PREFIX}" is reserved for AI model servers`);
	}
	if (kubernetes) {
		if (runtime !== 'container') throw new ValidationError('Kubernetes machines must use the container runtime');
		const expected = kubernetesReleaseImage(kubernetes.release);
		if (image !== expected) throw new ValidationError(`workload.image must be ${expected} for k3s ${kubernetes.release}`);
		if (!id.startsWith(KUBERNETES_ID_PREFIX) || id.length === KUBERNETES_ID_PREFIX.length)
			throw new ValidationError(`Kubernetes machines need an id starting with "${KUBERNETES_ID_PREFIX}"`);
		if (secrets.length > 0) throw new ValidationError('Kubernetes machines cannot take secrets');
		if (record.orgId === undefined) throw new ValidationError('Kubernetes machines need workload.orgId');
	} else if (id.startsWith(KUBERNETES_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${KUBERNETES_ID_PREFIX}" is reserved for Kubernetes machines`);
	}
	if (registry) {
		if (runtime !== 'container') throw new ValidationError('Registry workloads must use the container runtime');
		const pinned = registryImage(registry);
		if (image !== pinned && image !== pinned.split('@')[0])
			throw new ValidationError(`workload.image must be ${pinned} for ${registry.engine} ${registry.version}`);
		try {
			assertRegistryId(id);
		} catch (error) {
			throw new ValidationError((error as Error).message);
		}
		if (secrets.length > 0) throw new ValidationError('Registry workloads take no secrets');
	} else if (id.startsWith(REGISTRY_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${REGISTRY_ID_PREFIX}" is reserved for the registry`);
	}
	let cloudShell: { diskMb: number } | undefined;
	if (record.cloudShell !== undefined) {
		const profile = assertRecord(record.cloudShell, 'workload.cloudShell');
		const diskMb = assertInteger(profile.diskMb, 'workload.cloudShell.diskMb', CLOUD_SHELL_DISK_MB.min, CLOUD_SHELL_DISK_MB.max);
		if (runtime !== 'container') throw new ValidationError('Cloud shells must use the container runtime');
		if (!CLOUD_SHELL_ID.test(id)) throw new ValidationError(`Cloud shells need an id like "${CLOUD_SHELL_ID_PREFIX}…"`);
		if (database || objectStorage || broker || aiServer || registry || kubernetes)
			throw new ValidationError('A cloud shell cannot have another managed profile');
		if (record.ingress !== 'none') throw new ValidationError('Cloud shells are workers (ingress "none")');
		if (secrets.length > 0) throw new ValidationError('Cloud shells take no secrets');
		// The home disk is the only persistent mount; everything else about the shell is fixed.
		for (const key of ['volumes', 'volumeId', 'runner', 'identity', 'addHosts', 'pooler', 'command'] as const)
			if (record[key] !== undefined && !(Array.isArray(record[key]) && (record[key] as unknown[]).length === 0))
				throw new ValidationError(`Cloud shells cannot set workload.${key}`);
		if (record.dataSizeMb !== undefined && record.dataSizeMb !== null)
			throw new ValidationError('Cloud shells keep their files on the home disk, not a data directory');
		cloudShell = { diskMb };
	} else if (id.startsWith(CLOUD_SHELL_ID_PREFIX)) {
		throw new ValidationError(`workload.id prefix "${CLOUD_SHELL_ID_PREFIX}" is reserved for cloud shells`);
	}

	const dataSizeMb =
		record.dataSizeMb === null || record.dataSizeMb === undefined
			? null
			: assertInteger(record.dataSizeMb, 'workload.dataSizeMb', 32, 65_536);

	const workload: WorkloadDesired = {
		id,
		...(orgId ? { orgId } : {}),
		...(networkName ? { networkName } : {}),		projectId: assertId(record.projectId, 'workload.projectId'),
		projectSlug: assertSlug(record.projectSlug, 'workload.projectSlug'),
		deploymentId: assertId(record.deploymentId, 'workload.deploymentId'),
		runtime,
		status: status as WorkloadStatus,
		release,
		upstream: assertString(record.upstream, 'workload.upstream', { max: 1024 }),
		memoryMb: assertMemoryMb(record.memoryMb, 'workload.memoryMb'),
		cpus: assertCpus(record.cpus, 'workload.cpus'),
		port: assertPort(record.port, 'workload.port'),
		healthPath: assertHealthPath(record.healthPath, 'workload.healthPath'),
		socketActivation: record.socketActivation === true,
		activationVersion: assertSha256(record.activationVersion, 'workload.activationVersion'),
		env: parseEnvRecord(record.env, 'workload.env'),
		secrets,
		dataSizeMb,
	};
	if (command) workload.command = command;
	if (record.engine !== undefined) {
		if (record.engine !== 'node') throw new ValidationError('workload.engine must be "node" when present');
		if (runtime !== 'process') throw new ValidationError('Only process workloads may set workload.engine');
		workload.engine = 'node';
	}
	if (image) workload.image = image;
	if (workloadCompose) workload.compose = workloadCompose;
	if (workloadFunction) workload.function = workloadFunction;
	if (database) workload.database = database;
	if (record.pooler !== undefined) {
		if (!database) throw new ValidationError('workload.pooler is only valid for a database workload');
		if (database.engine !== 'postgres')
			throw new ValidationError('workload.pooler is only valid for a postgres database');
		if (database.replica) throw new ValidationError('A database replica has no pooler');
		const pooler = assertRecord(record.pooler, 'workload.pooler');
		workload.pooler = { port: assertPort(pooler.port, 'workload.pooler.port') };
	}
	if (objectStorage) workload.objectStorage = objectStorage;
	if (broker) workload.broker = broker;
	if (aiServer) workload.aiServer = aiServer;
	if (kubernetes) workload.kubernetes = kubernetes;
	if (registry) workload.registry = registry;
	if (cloudShell) workload.cloudShell = cloudShell;
	if (record.ingress !== undefined) {
		if (record.ingress !== 'none') throw new ValidationError('workload.ingress must be "none" when present');
		if (database || objectStorage || broker || aiServer || registry || kubernetes) throw new ValidationError('Managed services cannot be workers');
		workload.ingress = 'none';
	}
	if (record.runner !== undefined) {
		const runner = assertRecord(record.runner, 'workload.runner');
		if (runner.provider !== 'github') throw new ValidationError('workload.runner.provider must be "github"');
		if (runtime !== 'container') throw new ValidationError('Runner workloads must use the container runtime');
		if (workload.ingress !== 'none') throw new ValidationError('Runner workloads must be workers (ingress "none")');
		if (dataSizeMb !== null) throw new ValidationError('Runner workloads cannot keep a data directory');
		workload.runner = { provider: 'github' };
	}
	if (record.identity !== undefined) {
		if (record.identity !== true) throw new ValidationError('workload.identity must be true when present');
		if (runtime === 'function') throw new ValidationError('Function workloads do not get a workload identity');
		if (database || objectStorage || broker || aiServer || registry || kubernetes)
			throw new ValidationError('Managed services do not get a workload identity');
		if (workload.runner) throw new ValidationError('Ephemeral runners do not get a workload identity');
		workload.identity = true;
	}
	if (record.addHosts !== undefined) {
		if (runtime !== 'container' && runtime !== 'compose')
			throw new ValidationError('Only container and compose workloads may set workload.addHosts');
		if (database || objectStorage || broker || aiServer || registry || kubernetes)
			throw new ValidationError('Managed services do not take workload.addHosts');
		const addHosts = parseAddHosts(record.addHosts);
		if (addHosts.length > 0) workload.addHosts = addHosts;
	}
	const volumes = parseWorkloadVolumes(record.volumes);
	if (volumes.length > 0) workload.volumes = volumes;
	const volumeId = record.volumeId === undefined ? undefined : assertId(record.volumeId, 'workload.volumeId');
	if (volumeId) {
		// Disks hold managed-service data dirs (D169); an app workload reaches one only through an app volume.
		if (!database && !objectStorage && !broker && !kubernetes)
			throw new ValidationError('workload.volumeId is only valid for a database, objectStorage, broker or kubernetes workload');
		workload.volumeId = volumeId;
	}
	if (record.stopTimeoutSeconds !== undefined) {
		if (database || objectStorage || broker || aiServer || registry || kubernetes)
			throw new ValidationError('workload.stopTimeoutSeconds is only valid for apps');
		workload.stopTimeoutSeconds = assertInteger(record.stopTimeoutSeconds, 'workload.stopTimeoutSeconds', 1, 3_600);
	}
	return workload;
}

/** Validate and normalize `activation` in the same request. */
export function parseActivation(value: unknown, workload?: WorkloadDesired): WorkloadActivation {
	const record = assertRecord(value, 'activation');
	const workloadId = assertId(record.workloadId, 'activation.workloadId');
	const activationVersion = assertSha256(record.activationVersion, 'activation.activationVersion');
	if (workload) {
		if (workloadId !== workload.id)
			throw new ValidationError('activation.workloadId does not match workload.id');
		if (activationVersion !== workload.activationVersion)
			throw new ValidationError('activation.activationVersion does not match the desired workload');
	}

	const env = parseEnvRecord(record.env, 'activation.env');
	const rawFiles = record.files === undefined ? {} : assertRecord(record.files, 'activation.files');
	const files: Record<string, string> = {};
	let total = 0;
	for (const [rawName, rawValue] of Object.entries(rawFiles)) {
		const name = assertSecretName(rawName, 'activation.files name');
		const value = assertString(rawValue, `activation.files.${name}`, { max: MAX_SECRET_BYTES });
		total += Buffer.byteLength(value);
		if (total > MAX_ACTIVATION_BYTES)
			throw new ValidationError(`activation files exceed ${MAX_ACTIVATION_BYTES} bytes`);
		if (workload && !workload.secrets.some((secret) => secret.name === name && secret.delivery === 'file'))
			throw new ValidationError(`activation file ${name} is not a file secret of this workload`);
		files[name] = value;
	}

	const registryAuth = parseRegistryAuth(record.registryAuth, workload);
	const identity = parseWorkloadIdentityActivation(record.identity, workload);
	return {
		workloadId,
		activationVersion,
		env,
		files,
		...(registryAuth?.length ? { registryAuth } : {}),
		...(identity ? { identity } : {}),
	};
}

/** The activation's workload JWT. Only a workload that opted in may receive one. */
export function parseWorkloadIdentityActivation(
	value: unknown,
	workload?: WorkloadDesired,
): WorkloadIdentityActivation | undefined {
	if (value === undefined) return undefined;
	const record = assertRecord(value, 'activation.identity');
	if (workload && !workload.identity)
		throw new ValidationError('activation.identity is only valid for a workload with identity enabled');
	const token = assertString(record.token, 'activation.identity.token', { max: 16_384 });
	if (token.split('.').length !== 3) throw new ValidationError('activation.identity.token must be a signed JWT');
	return { token };
}

/**
 * The agent-rendered workerd config, shim and optional binding-service modules. They are data, not
 * commands: bounded, UTF-8 text with no NUL byte, written by the helper under its own runtime
 * directory. The helper never parses the capnp. Since phase 2 the config may carry Hyperdrive
 * credentials (workerd has no `fromEnvironment` form for that binding), which is why it is written
 * as a 0600 systemd credential and never treated as a release artifact.
 */
export function parseFunctionFiles(value: unknown, label = 'request.function'): WorkloadFunctionFiles {
	const record = assertRecord(value, label);
	for (const key of Object.keys(record)) {
		if (key !== 'config' && key !== 'shim' && key !== 'files')
			throw new ValidationError(`${label}.${key} is not supported`);
	}
	const bounded = (raw: unknown, name: string, limit: number): string => {
		const text = assertString(raw, `${label}.${name}`, { max: limit });
		if (Buffer.byteLength(text) > limit)
			throw new ValidationError(`${label}.${name} must be at most ${limit} bytes`);
		return text;
	};
	const config = bounded(record.config, 'config', MAX_FUNCTION_CONFIG_BYTES);
	const shim = bounded(record.shim, 'shim', MAX_FUNCTION_SHIM_BYTES);
	if (record.files === undefined) return { config, shim };

	// Binding-service modules are written as systemd credentials. Each name is a credential name
	// (the capnp `embed` target), so it is lower-case, hyphenated and never one of the fixed two.
	const rawFiles = assertRecord(record.files, `${label}.files`);
	const names = Object.keys(rawFiles);
	if (names.length > MAX_FUNCTION_FILES)
		throw new ValidationError(`${label}.files must contain at most ${MAX_FUNCTION_FILES} files`);
	const files: WorkloadFunctionExtraFiles = {};
	let total = 0;
	for (const name of names) {
		if (!FUNCTION_FILE_NAME_PATTERN.test(name))
			throw new ValidationError(`${label}.files name "${name}" must match ${FUNCTION_FILE_NAME_PATTERN}`);
		if (RESERVED_FUNCTION_FILE_NAMES.has(name) || /^module-\d+$/.test(name))
			throw new ValidationError(`${label}.files name "${name}" is reserved`);
		const fileLabel = `${label}.files.${name}`;
		const text = assertString(rawFiles[name], fileLabel, { max: MAX_FUNCTION_FILE_BYTES });
		const bytes = Buffer.byteLength(text);
		if (bytes > MAX_FUNCTION_FILE_BYTES)
			throw new ValidationError(`${fileLabel} must be at most ${MAX_FUNCTION_FILE_BYTES} bytes`);
		total += bytes;
		if (total > MAX_FUNCTION_FILES_BYTES)
			throw new ValidationError(`${label}.files must total at most ${MAX_FUNCTION_FILES_BYTES} bytes`);
		files[name] = text;
	}
	return { config, shim, files };
}

export interface ParsedApplyRequest {
	workload: WorkloadDesired;
	activation: WorkloadActivation;
	/** Present iff the workload is a function. */
	function?: WorkloadFunctionFiles;
}

/** Parse the full helper apply body. */
export function parseApplyRequest(value: unknown): ParsedApplyRequest {
	const record = assertRecord(value, 'request');
	const workload = parseWorkload(record.workload);
	let functionFiles: WorkloadFunctionFiles | undefined;
	if (record.function !== undefined) {
		if (workload.runtime !== 'function')
			throw new ValidationError('request.function is only valid for a function workload');
		functionFiles = parseFunctionFiles(record.function);
	} else if (workload.runtime === 'function') {
		throw new ValidationError('Function workloads need request.function.config and request.function.shim');
	}
	const activation = parseActivation(record.activation, workload);
	return functionFiles ? { workload, activation, function: functionFiles } : { workload, activation };
}

/**
 * The studio verbs (`POST /v1/studio/start|stop`, plan 22) take nothing: the unit name is fixed in
 * the helper. Any query string or body, even `{}`, is refused rather than ignored.
 */
export function assertNoVerbInput(input: { search: string; body: string }): void {
	if (input.search !== '') throw new ValidationError('This verb takes no query parameters');
	if (input.body !== '') throw new ValidationError('This verb takes no request body');
}
