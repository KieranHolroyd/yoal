import type { DatabasePitrRepoConfig, DatabasePitrRepository, FeatureFlags, FeatureName, PlatformObjectStoreKind } from '@yoal/contracts';
import { CONTAINER_CONSOLE_DEFAULT_PORT, FEATURE_FLAGS, parseFeatureFlags, STUDIO_DEFAULT_PORT } from '@yoal/contracts';
import { readFileSync } from 'node:fs';
import type { ObjectStore } from './object-store.ts';
import type { DnsProvider } from './steering/dns/provider.ts';
import type { IngressProber } from './steering/dns-failover/probe.ts';
import type { VipControl } from './steering/vip/driver.ts';
import { hmac } from './util.ts';

export interface EmailMessage {
	to: string;
	subject: string;
	text: string;
	html?: string;
	/**
	 * Labels for Yoal Email's message log when the platform sends through the mail node
	 * (`yoal: <kind>`); an SMTP relay ignores them.
	 */
	tags?: Record<string, string>;
}

/** SES SMTP in v1 (D22); the interface keeps webhooks and future transports symmetric. */
export interface EmailTransport {
	send(message: EmailMessage): Promise<void>;
}

/** One directly reachable control node, declared by the operator as `nodeId=url`. */
export interface ControlAddress {
	nodeId: string;
	url: string;
}

/**
 * What a notifier receives. `status`, `url` and `labels` are set by metric alert rules
 * (docs/ALERTS.md); system alerts leave them out, and a notifier may ignore them.
 */
export interface AlertMessage {
	key: string;
	title: string;
	detail: string;
	severity: 'info' | 'warning' | 'critical';
	/** `resolved` arrives with severity `info`. Absent means firing. */
	status?: 'firing' | 'resolved';
	/** Deep link to the alert in the dashboard. */
	url?: string;
	/** Series labels, e.g. `{ host: 'shop.example.com' }`. */
	labels?: Record<string, string>;
}

export interface Notifier {
	name: string;
	notify(alert: AlertMessage): Promise<void>;
}

/** This install's platform object store and, when it is S3-compatible, how to reach it. */
export interface PlatformStoreInfo {
	/** `YOAL_OBJECT_STORE`: `local` on a single-node install, otherwise the external store. */
	kind: PlatformObjectStoreKind;
	/**
	 * Present only for an S3-compatible store (`r2`, or an S3 target). The registry renders zot's
	 * S3 driver from it (HA-PLAN H28/W12); Azure and GCS are refused there with a named fix.
	 */
	s3?: {
		endpoint: string;
		bucket: string;
		region: string;
		accessKeyId: string;
		secretAccessKey: string;
		pathStyle: boolean;
	};
}

export interface CoreConfig {
	dataDir: string;
	/** Platform origin, e.g. `https://control.example.com`. */
	platformOrigin: string;
	/** Content domain, e.g. `examplecloud.com`. */
	contentDomain: string;
	objectStore: ObjectStore;
	/**
	 * The platform store's kind and S3 coordinates (HA-PLAN H28/W12). Optional so storage-only
	 * tests and embedders keep working: absent means a `local` store.
	 */
	platformStore?: PlatformStoreInfo;
	/** 32-byte master key for envelope encryption (systemd-creds in production). */
	masterKey: Uint8Array;
	/** HMAC secret for host-only site cookies; agents receive per-project derived keys. */
	siteCookieSecret: string;
	/** Secret used to sign local object-store URLs. */
	objectStoreSecret: string;
	/** Prevents duplicate deploys of the same artifact within one project. */
	dedupeWindowSeconds?: number;
	/** Agent version nodes should run: the control plane's own release version (D99). */
	desiredAgentVersion?: string;
	/** GitHub repository signed releases are published in (`owner/name`), for node updates (D99). */
	releaseRepo?: string;
	email?: EmailTransport;
	notifiers?: Notifier[];
	/** Injected clock for tests. */
	now?: () => number;
	/** The node that terminates ingress; the first registered node if unset. */
	edgeNodeId?: string;
	/** Shared HMAC secret for `Yoal-Access-Jwt`; delivered to ingresses by activation, never desired state. */
	accessJwtSecret?: string;
	/** ACME account email, for the TLS settings an ingress renders from desired state. */
	acmeEmail?: string;
	/** ACME directory override (e.g. Let's Encrypt staging), public. */
	acmeCa?: string;
	/** The Cloudflare DNS-01 token; delivered to ingresses by activation, never desired state. */
	cloudflareApiToken?: string;
	/** The platform upstream an ingress on the control node dials (`unix//run/yoal/control.sock`). */
	platformUpstream?: string;
	/** This control node's identity in the lease; `YOAL_NODE_ID` or the host name when unset. */
	controlNodeId?: string;
	/**
	 * Set only when every data node runs the W11 member machine with a direct arbiter transport and
	 * a peer channel, so a database primary really fences itself before its TTL. Automatic
	 * promotion refuses to install without it (HA-PLAN F1).
	 */
	dbMemberSelfFencing?: boolean;
	/** `YOAL_CONTROL_ROLE=standby` marks an enrolled warm standby; absent means primary-capable. */
	controlRole?: 'primary' | 'standby';
	/**
	* A standby whose dashboard-managed settings differ from the primary's record hands the change
	* here (platform-env-sync.ts); the control-plane app queues it for this host's root helper.
	*/
	platformEnvApply?: (change: import('./platform-env-sync.ts').PlatformEnvChange) => void;
	/**
	 * H40 (D303): a `controlRole: 'standby'` process (read-only `yoal.db`) that won the lease hands
	 * its own promotion to this host's root helper here: stop the follower, rewrite
	 * `YOAL_CONTROL_ROLE=primary`, restart into read-write mode. Return false (or throw) when the
	 * request could not be queued, so the next lease tick asks again.
	 */
	controlPromote?: (request: { nodeId: string; epoch: number }) => boolean | void;
	/**
	 * Direct control endpoints an agent may try, bound to a node id (`YOAL_CONTROL_ADDRESSES`,
	 * comma separated, each `nodeId=url`). A node without a declared address falls back to the
	 * platform origin. Position is never used to pair an address with a node.
	 */
	controlAddresses?: ControlAddress[];
	/** The allowlisted config digest the primary delivered at enrolment; promotion compares it. */
	controlConfigDigest?: string;
	/** File the enrolment wrote with the expected key/config fingerprints (default under dataDir). */
	controlEnrolmentPath?: string;
	/** File the restore/enrolment writes with control replica replay status. */
	controlReplicaStatusPath?: string;
	/**
	 * Loopback port of the edge's internal S3 gateway (Caddy). The control plane reaches every
	 * managed instance through it to browse and manage objects (D82).
	 */
	storageGatewayPort?: number;
	/**
	 * Full URL of the S3 gateway, overriding `http://127.0.0.1:<storageGatewayPort>`. For a dev
	 * control plane that does not share a host with the edge Caddy: point it at a node's Caddy
	 * listener (e.g. `http://192.168.0.9:8080`), which routes `s3-<id>.storage.internal` itself.
	 */
	storageGatewayUrl?: string;
	/**
	 * Loopback port of the edge's internal database gateway (Caddy). The control plane reaches an
	 * on-demand studio on any node through it (D60), mirroring the S3 gateway (D82).
	 */
	databaseGatewayPort?: number;
	/**
	 * Loopback port of every node's native studio front (plan 22). One fixed port per node, so the
	 * gateway needs one route per node rather than one per session.
	 */
	studioPort?: number;
	/**
	 * Image every cloud shell runs (D236, `YOAL_CLOUD_SHELL_IMAGE`); unset uses
	 * `ghcr.io/kieranholroyd/yoal-cloud-shell:<this release>`.
	 */
	cloudShellImage?: string;
	/** Loopback port of each node's container console front (D127, `YOAL_CONTAINER_CONSOLE_PORT`). */
	containerConsolePort?: number;
	/**
	 * The overlay port the ACME lease holder answers HTTP-01 challenges on, where every other
	 * ingress relays (HA-PLAN H20, W7). Default 8089 (`YOAL_ACME_CHALLENGE_PORT`).
	 */
	acmeChallengePort?: number;
	/** Largest object a single dashboard/API upload may send, in bytes (default 100 MiB). */
	storageObjectMaxBytes?: number;
	/** Injected S3 transport for tests; production uses the global fetch. */
	storageFetch?: typeof fetch;
	/** Injected GitHub API transport for tests (plan 21); production uses the global fetch. */
	githubFetch?: typeof fetch;
	/** Injected GitLab/Gitea/Forgejo API transport for tests (docs/FORGES.md); production uses the global fetch. */
	forgeFetch?: typeof fetch;
	/**
	 * Injected container-registry transport for deploy-time digest pinning (docs/REGISTRY.md R1).
	 * Production uses the global fetch; under `bun test` pinning is skipped unless this is set.
	 */
	registryFetch?: typeof fetch;
	/** Injected transport for the health "Test now" probe (D382); production uses the global fetch. */
	healthFetch?: typeof fetch;
	/**
	 * Injected DNS provider for the steering drivers (HA-PLAN H18). Production reads the
	 * environment; tests supply a fake so no token or real zone is involved. `null` disables the
	 * driver's writes while still running preflight and probes.
	 */
	dnsProvider?: DnsProvider | null;
	/** Injected ingress prober for the steering drivers; production probes the public addresses. */
	ingressProber?: IngressProber;
	/**
	 * Injected keepalived transport for the `vip` driver (HA-PLAN H18). Production uses the helper
	 * sockets named by `YOAL_VIP_HELPER_SOCKETS`; tests supply a fake so no node is touched.
	 */
	vipControl?: VipControl | null;
	/** Injected webhook transport for the `webhook` driver; production uses the global fetch. */
	webhookFetch?: typeof fetch;
	/**
	 * Resolved `YOAL_FEATURE_*` flags. Optional so existing tests and embedders keep working;
	 * services must read them through `featureEnabled`, which falls back to the registry defaults.
	 */
	features?: FeatureFlags;
	/**
	 * pgBackRest repository for PITR. Only used when `features.PITR` is on. Credentials stay in the
	 * control-plane process and are handed to a node through the authenticated activation endpoint,
	 * never through desired state or the SQLite index.
	 */
	/** S3 from the environment today; an Azure or GCS store (HA-PLAN W3) is lane E's to configure. */
	pitrRepository?: DatabasePitrRepository;
}

/**
 * `YOAL_CONTROL_ROLE` is fail-closed: an unknown value is a configuration error, not a silent
 * `primary`. Absent still means primary-capable for an existing single-node install.
 */
export function parseControlRole(value: string | undefined): 'primary' | 'standby' | undefined {
	if (value === undefined || value.trim() === '') return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === 'primary' || normalized === 'standby') return normalized;
	throw new Error(`Invalid YOAL_CONTROL_ROLE "${value}": use primary or standby.`);
}

/** `YOAL_CONTROL_ADDRESSES=nodeId=url,nodeId=url`; the node id is the binding, never the order. */
export function parseControlAddresses(value: string | undefined): ControlAddress[] | undefined {
	if (value === undefined || value.trim() === '') return undefined;
	const addresses: ControlAddress[] = [];
	for (const entry of value.split(',')) {
		const text = entry.trim();
		if (!text) continue;
		const separator = text.indexOf('=');
		if (separator <= 0)
			throw new Error(`Invalid YOAL_CONTROL_ADDRESSES entry "${text}": use nodeId=url.`);
		const nodeId = text.slice(0, separator).trim();
		const url = text.slice(separator + 1).trim().replace(/\/+$/, '');
		if (!nodeId || !/^https?:\/\/[^\s]+$/i.test(url))
			throw new Error(`Invalid YOAL_CONTROL_ADDRESSES entry "${text}": use nodeId=http(s)://url.`);
		addresses.push({ nodeId, url });
	}
	return addresses.length > 0 ? addresses : undefined;
}

/**
 * The service-layer config: `overrides` first, then `YOAL_*` environment variables (docs/OPS.md §2),
 * then defaults. The control plane builds its config through this, so every variable read here
 * reaches the running platform; pass `env` to resolve against something other than `process.env`.
 */
export function coreConfigFromEnv(
	overrides: Partial<CoreConfig> & Pick<CoreConfig, 'objectStore' | 'masterKey' | 'dataDir'>,
	env: Record<string, string | undefined> = process.env,
): CoreConfig {
	const platformOrigin = (overrides.platformOrigin ?? env.YOAL_PLATFORM_ORIGIN ?? 'http://localhost:5173').replace(/\/$/, '');
	const contentDomain = overrides.contentDomain ?? env.YOAL_CONTENT_DOMAIN ?? 'localhost';
	const siteCookieSecret =
		overrides.siteCookieSecret ?? env.YOAL_SITE_COOKIE_SECRET ?? env.BETTER_AUTH_SECRET ?? 'dev-site-cookie-secret-change-me';
	const objectStoreSecret =
		overrides.objectStoreSecret ?? env.YOAL_OBJECT_STORE_SECRET ?? env.BETTER_AUTH_SECRET ?? 'dev-object-store-secret-change-me';
	return {
		...overrides,
		platformOrigin,
		contentDomain,
		siteCookieSecret,
		objectStoreSecret,
		desiredAgentVersion: overrides.desiredAgentVersion ?? env.YOAL_AGENT_VERSION ?? '0.1.0',
		releaseRepo: overrides.releaseRepo ?? env.YOAL_REPO ?? 'KieranHolroyd/yoal',
		// The installer writes `YOAL_EDGE_NODE_ID=` before enrolment; empty means unset.
		edgeNodeId: overrides.edgeNodeId ?? (env.YOAL_EDGE_NODE_ID || undefined),
		// Ingress-set settings (HA-PLAN H17/G5/G8). The ACME email and CA are public; the access and
		// Cloudflare secrets reach an ingress only through the node-authenticated activation endpoint.
		accessJwtSecret: overrides.accessJwtSecret ?? (env.YOAL_ACCESS_JWT_SECRET?.trim() || undefined),
		acmeEmail: overrides.acmeEmail ?? (env.YOAL_ACME_EMAIL?.trim() || undefined),
		acmeCa: overrides.acmeCa ?? (env.YOAL_ACME_CA?.trim() || undefined),
		cloudflareApiToken:
			overrides.cloudflareApiToken ??
			(env.YOAL_CLOUDFLARE_API_TOKEN?.trim() ||
				// The installer writes `YOAL_CLOUDFLARE_TOKEN_FILE`; bootstrapped nodes the `_API_` spelling.
				readSecretFileSync(env.YOAL_CLOUDFLARE_API_TOKEN_FILE || env.YOAL_CLOUDFLARE_TOKEN_FILE)),
		platformUpstream: overrides.platformUpstream ?? (env.YOAL_PLATFORM_UPSTREAM?.trim() || undefined),
		controlNodeId: overrides.controlNodeId ?? (env.YOAL_NODE_ID?.trim() || undefined),
		dbMemberSelfFencing:
			overrides.dbMemberSelfFencing ?? (env.YOAL_DB_MEMBER_SELF_FENCING === '1' || env.YOAL_DB_MEMBER_SELF_FENCING === 'true'),
		controlRole: overrides.controlRole ?? parseControlRole(env.YOAL_CONTROL_ROLE),
		controlAddresses: overrides.controlAddresses ?? parseControlAddresses(env.YOAL_CONTROL_ADDRESSES),
		controlConfigDigest: overrides.controlConfigDigest ?? (env.YOAL_CONTROL_CONFIG_DIGEST?.trim() || undefined),
		controlEnrolmentPath:
			overrides.controlEnrolmentPath ?? (env.YOAL_CONTROL_ENROLMENT_FILE?.trim() || undefined),
		controlReplicaStatusPath:
			overrides.controlReplicaStatusPath ?? (env.YOAL_CONTROL_REPLICA_STATUS?.trim() || undefined),
		storageGatewayPort:
			overrides.storageGatewayPort ?? positiveInteger(env.YOAL_STORAGE_GATEWAY_PORT, 8081),
		storageGatewayUrl: overrides.storageGatewayUrl ?? (env.YOAL_STORAGE_GATEWAY_URL?.replace(/\/+$/, '') || undefined),
		databaseGatewayPort:
			overrides.databaseGatewayPort ?? positiveInteger(env.YOAL_DATABASE_GATEWAY_PORT, 8082),
		studioPort: overrides.studioPort ?? positiveInteger(env.YOAL_STUDIO_PORT, STUDIO_DEFAULT_PORT),
		cloudShellImage: overrides.cloudShellImage ?? (env.YOAL_CLOUD_SHELL_IMAGE?.trim() || undefined),
		containerConsolePort:
			overrides.containerConsolePort ?? positiveInteger(env.YOAL_CONTAINER_CONSOLE_PORT, CONTAINER_CONSOLE_DEFAULT_PORT),
		acmeChallengePort: overrides.acmeChallengePort ?? positiveInteger(env.YOAL_ACME_CHALLENGE_PORT, 8089),
		storageObjectMaxBytes:
			overrides.storageObjectMaxBytes ?? positiveInteger(env.YOAL_STORAGE_OBJECT_MAX_BYTES, 104_857_600),
		features: overrides.features ?? parseFeatureFlags(env),
		pitrRepository: overrides.pitrRepository ?? pitrRepositoryFromEnv(env),
	};
}

/**
 * A complete pgBackRest repository from environment variables. Incomplete configuration returns
 * undefined: PITR then fails closed with a clear "repository not configured" error rather than
 * writing a half-valid config. Endpoint is optional (AWS S3); path-style defaults on because
 * RustFS/MinIO/Garage need it.
 */
function pitrRepositoryFromEnv(env: Record<string, string | undefined>): DatabasePitrRepoConfig | undefined {
	const bucket = env.YOAL_PITR_REPO_BUCKET?.trim();
	const accessKeyId = env.YOAL_PITR_ACCESS_KEY_ID?.trim();
	const secretAccessKey = env.YOAL_PITR_SECRET_ACCESS_KEY?.trim();
	if (!bucket || !accessKeyId || !secretAccessKey) return undefined;
	return {
		kind: 's3',
		endpoint: env.YOAL_PITR_REPO_ENDPOINT?.trim() || null,
		bucket,
		region: env.YOAL_PITR_REPO_REGION?.trim() || 'us-east-1',
		pathPrefix: env.YOAL_PITR_REPO_PREFIX?.trim() || 'yoal/pitr',
		forcePathStyle: !['0', 'false', 'off', 'no'].includes(
			(env.YOAL_PITR_REPO_FORCE_PATH_STYLE ?? 'true').trim().toLowerCase(),
		),
		accessKeyId,
		secretAccessKey,
	};
}

/** Resolve a flag for a CoreConfig, using the registry default when no flags were injected. */
export function featureEnabled(config: Pick<CoreConfig, 'features'>, name: FeatureName): boolean {
	return config.features?.[name] ?? FEATURE_FLAGS[name].default;
}

function positiveInteger(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Trimmed file contents, or undefined when unset/unreadable; for `*_FILE` secret settings. */
function readSecretFileSync(path: string | undefined): string | undefined {
	if (!path) return undefined;
	try {
		const value = readFileSync(path, 'utf8').trim();
		return value || undefined;
	} catch {
		return undefined;
	}
}

/**
 * Per-project HMAC key for the agent's host-only cookie (never the platform session key).
 *
 * `epoch` is the project's visitor-session epoch: "sign out everyone" bumps it, which rotates the
 * key so every cookie and callback token signed under the old one stops verifying. Epoch 0 keeps
 * the original derivation, so cookies issued before epochs existed stay valid.
 *
 * A Yoal Access host passes its policy id and revocation version instead. Once the policy has been
 * revoked (`version > 0`) the key is derived from `(project, epoch, policy, version)`, so revoking
 * one policy leaves visitors on other policies for the same project signed in while "sign out
 * everyone" still rotates every key. Version 0 falls back to the project epoch, preserving cookies
 * issued before per-policy versions existed.
 */
export interface SiteKeyPolicy {
	id: string;
	version: number;
}

export function siteKeyFor(
	secret: string,
	projectId: string,
	epoch = 0,
	policy?: SiteKeyPolicy | null,
): string {
	if (policy && policy.version > 0)
		return hmac(secret, `site-key:${projectId}:${epoch}:policy:${policy.id}:${policy.version}`);
	return hmac(secret, epoch > 0 ? `site-key:${projectId}:${epoch}` : `site-key:${projectId}`);
}
