import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	FEATURE_FLAGS,
	FUNCTION_ANALYTICS_PORT,
	featureEnvKey,
	parseFeatureFlagValue,
	type FeatureName,
} from '@yoal/contracts';
import { BUILD_VERSION } from './build-version.ts';

/**
 * Agent runtime configuration. Everything comes from the process environment so the compiled
 * binary can be dropped into a systemd unit with an EnvironmentFile (DESIGN §11).
 *
 * `yoal-agent join` writes `${dataDir}/node.json`; when the node id/token/control URL are not in
 * the environment, this loader falls back to that file so the unit only needs `YOAL_DATA_DIR`.
 */

export interface AgentConfig {
	/** Control-plane origin, no trailing slash. */
	controlUrl: string;
	/**
	 * Edge node only: the control plane's unix socket. Requests for `controlUrl` go there instead
	 * of through Caddy (control-socket.ts, D105).
	 */
	controlSocket: string | null;
	/** Bearer token issued by `yoal-agent join`. */
	nodeToken: string;
	/** Stable id of this node (`nod_…`). */
	nodeId: string;
	/**
	 * This host's own control-plane `/readyz`, used for the heartbeat's `control` field. Set when
	 * the agent is co-located with a control plane; null means the node has no local control plane
	 * and the heartbeat omits `control`.
	 */
	controlLocalUrl: string | null;
	/** Root for cached state, releases and site symlinks. */
	dataDir: string;
	/** What yoal-storage.service last applied (D48). */
	storageStateFile: string;
	/** Dropped to ask yoal-storage.service to apply the desired storage paths. */
	storageRequestFile: string;
	agentVersion: string;
	/** Caddy admin API socket. Caddy is never reachable over TCP (D7). */
	caddyAdminSocket: string;
	/** Public listeners Caddy should bind. */
	caddyListen: string[];
	/** Agent-owned state files the ingress health routes stat (HA-PLAN H19). */
	ingressHealthDir: string;
	/** Unix socket the agent serves forward_auth / metrics on. */
	agentSocket: string;
	/** Optional Caddy JSON access log to aggregate into telemetry. */
	caddyAccessLog: string | null;
	/** Host-only site session cookie name. */
	cookieName: string;
	/** Host-only Yoal Access session cookie name (IAM.md I25). */
	accessCookieName: string;
	/** HMAC secret for `Yoal-Access-Jwt`; null falls back to the route's site key. */
	accessJwtSecret: string | null;
	/** How long a verified Yoal Access decision is cached (IAM.md §11.1, S6). */
	accessCacheMs: number;
	/** Dev-only: emit non-Secure cookies and http return URLs. */
	insecureHttp: boolean;
	/** Terminate TLS in Caddy with ACME (DNS-01 when a Cloudflare token is present). */
	tls: boolean;
	/** ACME account email; required for TLS in production. */
	acmeEmail: string | null;
	/** Optional ACME directory override (e.g. Let's Encrypt staging). */
	acmeCa: string | null;
	/** Cloudflare API token used by Caddy's DNS-01 challenge provider. */
	cloudflareApiToken: string | null;
	/** Overrides the content domain from desired state. */
	contentDomain: string | null;
	/** Platform dashboard/API/MCP host served by Caddy (e.g. control.example.com). */
	platformHost: string | null;
	/** Control-plane upstream, usually a unix socket. */
	platformUpstream: string;
	/**
	 * Where to read served TLS certificates for the expiry alert (DESIGN §8), or null when this
	 * node doesn't terminate TLS. Defaults to loopback on the first non-:80 Caddy listen port.
	 */
	certProbe: { host: string; port: number } | null;
	/** `YOAL_CERT_PROBE_ADDR=off`: never probe, even when desired state turns TLS on. */
	certProbeOff: boolean;
	/** Root-only helper socket that renders systemd units (tier 2/3). */
	helperSocket: string;
	/** Node workload-slice memory budget applied to `yoal-workloads.slice`. */
	workloadSliceMb: number;
	/** Directory where socket-activated workloads expose `<id>.sock` (functions) or `<projectId>.sock` (process apps). */
	workloadSocketDir: string;
	/** How long to wait for `healthPath` before reporting a workload as starting. */
	workloadHealthTimeoutMs: number;
	/**
	 * Loopback port the Analytics Engine sink serves function writes on (fixed by the rendered config).
	 * Function hosts render it as an `external` service; the agent batches what arrives into its
	 * telemetry POST (docs/FUNCTIONS.md §4.5).
	 */
	functionAnalyticsPort: number;
	/** Drain workload stdout/stderr from the helper into the control plane. */
	logDrain: boolean;
	/** How often the agent asks the helper for new journal lines. */
	logDrainIntervalMs: number;
	/**
	 * Drain Yoal's own units into the `platform` log scope (docs/LOGS.md §5, LP5). Off when
	 * `YOAL_FEATURE_PLATFORM_LOGS=0` is set on the node; the control plane's flag also stops it.
	 */
	platformLogDrain: boolean;
	/** Bounded on-disk telemetry spool (HA-PLAN H28): bucket count and bytes. */
	telemetrySpoolBuckets: number;
	telemetrySpoolBytes: number;
	/**
	 * docs/LOGS.md kill switches, read from this agent's own environment (`YOAL_FEATURE_*` in
	 * /etc/yoal/yoal.env): LP6 edge request records + X-Request-Id, LP7 the OTLP logs receiver.
	 */
	edgeRequestLogs: boolean;
	otlpLogs: boolean;
}

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ConfigError';
	}
}

type Env = Record<string, string | undefined>;

interface NodeFile {
	controlUrl: string;
	nodeId: string;
	token: string;
}

function required(env: Env, name: string): string {
	const value = env[name]?.trim();
	if (!value) throw new ConfigError(`Missing required environment variable ${name}`);
	return value;
}

function optional(env: Env, name: string, fallback: string): string {
	const value = env[name]?.trim();
	return value ? value : fallback;
}

function optionalValue(env: Env, name: string): string | null {
	const value = env[name]?.trim();
	return value ? value : null;
}

function parseBooleanValue(value: string | undefined): boolean | undefined {
	if (value === undefined || value.trim() === '') return undefined;
	const normalized = value.trim().toLowerCase();
	if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
	if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
	throw new ConfigError(`Invalid boolean value "${value}"`);
}

function parseBoolean(env: Env, name: string): boolean {
	return parseBooleanValue(env[name]) ?? false;
}

function parseListen(value: string): string[] {
	const listen = value
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	if (listen.length === 0) throw new ConfigError('YOAL_CADDY_LISTEN must contain at least one address');
	for (const address of listen) {
		// Caddy accepts `:443`, `127.0.0.1:8080`, `unix/…`. Reject obvious typos early.
		if (!address.includes(':') && !address.startsWith('unix/'))
			throw new ConfigError(`Invalid Caddy listen address "${address}"`);
	}
	return listen;
}

/** The port of a listener address, or null for a unix socket / malformed value. */
function listenPort(address: string): number | null {
	if (address.startsWith('unix/')) return null;
	const index = address.lastIndexOf(':');
	if (index < 0) return null;
	const port = Number(address.slice(index + 1));
	return Number.isInteger(port) && port > 0 && port <= 65_535 ? port : null;
}

/**
 * With TLS on, Caddy owns the secure listeners and site-config adds a plain :80 redirect server
 * (HA-PLAN H19 "Listen addresses"). `YOAL_CADDY_LISTEN` is honoured instead of being ignored: an
 * ingress binding a balancer or floating address gets exactly the addresses it named. The default
 * `:443,:80` splits into today's `:443` content and `:80` redirect.
 */
export function splitIngressListen(
	listen: string[],
	tls: boolean,
): { content: string[]; http: string[] } {
	if (!tls) return { content: listen, http: [] };
	const content = listen.filter((address) => listenPort(address) !== 80);
	if (content.length === 0)
		throw new ConfigError('YOAL_CADDY_LISTEN must include a secure listener when YOAL_TLS is on');
	return {
		content,
		http: listen.filter((address) => listenPort(address) === 80),
	};
}

/** `YOAL_CERT_PROBE_ADDR` (`host:port`, or `off`), else loopback on the TLS listen port. */
export function parseCertProbe(
	value: string | undefined,
	listen: string[],
	tls: boolean,
): { host: string; port: number } | null {
	const raw = value?.trim();
	if (raw === 'off' || raw === '0' || raw === 'false') return null;
	const parse = (address: string) => {
		const index = address.lastIndexOf(':');
		if (index === -1) return null;
		const port = Number(address.slice(index + 1));
		if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
		const host = address.slice(0, index).replace(/^\[|\]$/g, '');
		return { host: host === '' || host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host, port };
	};
	if (raw) {
		const probe = parse(raw);
		if (!probe) throw new ConfigError(`Invalid YOAL_CERT_PROBE_ADDR "${raw}" (expected host:port or off)`);
		return probe;
	}
	if (!tls) return null;
	const address = listen.find((entry) => !entry.startsWith('unix/') && !entry.endsWith(':80'));
	return address ? parse(address) : null;
}

function parseUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new ConfigError(`YOAL_CONTROL_URL is not a valid URL: ${value}`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:')
		throw new ConfigError('YOAL_CONTROL_URL must be http or https');
	return value.replace(/\/+$/, '');
}

function parseIntegerEnv(
	env: Env,
	name: string,
	fallback: number,
	min: number,
	max: number,
): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < min || value > max)
		throw new ConfigError(`${name} must be an integer between ${min} and ${max}`);
	return value;
}

/** Absolute host path for a socket/directory; no whitespace or control characters. */
function parseAbsolutePath(env: Env, name: string, fallback: string): string {
	const value = optional(env, name, fallback);
	if (!value.startsWith('/')) throw new ConfigError(`${name} must be an absolute path`);
	if (!/^[A-Za-z0-9._/@+-]+$/.test(value))
		throw new ConfigError(`${name} contains whitespace or unsupported characters`);
	return value;
}

function parseContentDomain(value: string | undefined): string | null {
	if (!value?.trim()) return null;
	const domain = value
		.trim()
		.toLowerCase()
		.replace(/^\.+/, '')
		.replace(/\.+$/, '');
	if (!domain || domain.includes('..') || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain))
		throw new ConfigError(`Invalid content domain "${value}"`);
	return domain;
}

/** `${dataDir}/node.json` for side processes (yoal-ai-gateway); null when absent or unreadable. */
export function readNodeCredentials(dataDir: string): NodeFile | null {
	try {
		return readNodeFile(join(dataDir, 'node.json'));
	} catch {
		return null;
	}
}

/** Read `${dataDir}/node.json` written by `yoal-agent join`. */
function readNodeFile(path: string): NodeFile | null {
	let text: string;
	try {
		text = readFileSync(path, 'utf8');
	} catch (error) {
		if (isNotFound(error)) return null;
		throw new ConfigError(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
	}

	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new ConfigError(`${path} is not valid JSON`);
	}
	if (typeof value !== 'object' || value === null) throw new ConfigError(`${path} has an invalid shape`);
	const record = value as Record<string, unknown>;
	if (
		typeof record.controlUrl !== 'string' ||
		typeof record.nodeId !== 'string' ||
		typeof record.token !== 'string' ||
		!record.controlUrl ||
		!record.nodeId ||
		!record.token
	)
		throw new ConfigError(`${path} is missing controlUrl, nodeId or token`);
	return { controlUrl: record.controlUrl, nodeId: record.nodeId, token: record.token };
}

function readSecretFile(path: string | null): string | null {
	if (!path) return null;
	try {
		const value = readFileSync(path, 'utf8').trim();
		return value || null;
	} catch (error) {
		throw new ConfigError(
			`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function loadConfig(env: Env = process.env): AgentConfig {
	const dataDir = optional(env, 'YOAL_DATA_DIR', '/var/lib/yoal-agent').replace(/\/+$/, '') || '/';
	const envControlUrl = env.YOAL_CONTROL_URL?.trim();
	const envNodeToken = env.YOAL_NODE_TOKEN?.trim();
	const envNodeId = env.YOAL_NODE_ID?.trim();

	// Only touch disk when at least one credential is missing, so a fully configured environment
	// does not depend on the node file at all.
	const nodeFile =
		envControlUrl && envNodeToken && envNodeId
			? null
			: readNodeFile(join(dataDir, 'node.json'));

	const controlUrl = parseUrl(envControlUrl || nodeFile?.controlUrl || required(env, 'YOAL_CONTROL_URL'));
	const nodeToken = envNodeToken || nodeFile?.token || required(env, 'YOAL_NODE_TOKEN');
	const nodeId = envNodeId || nodeFile?.nodeId || required(env, 'YOAL_NODE_ID');

	const insecureHttp = parseBoolean(env, 'YOAL_AGENT_INSECURE_HTTP');
	if (insecureHttp && env.NODE_ENV === 'production')
		throw new ConfigError('YOAL_AGENT_INSECURE_HTTP must not be enabled in production');

	const acmeEmail = optionalValue(env, 'YOAL_ACME_EMAIL');
	const tls = parseBooleanValue(env.YOAL_TLS) ?? acmeEmail !== null;
	if (tls && env.NODE_ENV === 'production' && !acmeEmail)
		throw new ConfigError('YOAL_ACME_EMAIL is required when YOAL_TLS is enabled in production');

	const caddyAccessLog = env.YOAL_CADDY_ACCESS_LOG?.trim();
	const caddyListen = parseListen(optional(env, 'YOAL_CADDY_LISTEN', ':443,:80'));
	const cookieName = optional(env, 'YOAL_SITE_COOKIE_COOKIE_NAME', '__yoal_s');
	if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(cookieName))
		throw new ConfigError('YOAL_SITE_COOKIE_COOKIE_NAME is not a valid cookie name');
	const accessCookieName = optional(env, 'YOAL_ACCESS_COOKIE_NAME', '__yoal_a');
	if (!/^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$/.test(accessCookieName))
		throw new ConfigError('YOAL_ACCESS_COOKIE_NAME is not a valid cookie name');

	const controlSocket = optionalValue(env, 'YOAL_CONTROL_SOCKET');
	if (controlSocket && !controlSocket.startsWith('/'))
		throw new ConfigError('YOAL_CONTROL_SOCKET must be an absolute path');
	const controlLocalUrl = optionalValue(env, 'YOAL_CONTROL_LOCAL_URL');
	if (controlLocalUrl !== null) {
		let parsed: URL;
		try {
			parsed = new URL(controlLocalUrl);
		} catch {
			throw new ConfigError(`YOAL_CONTROL_LOCAL_URL is not a valid URL: ${controlLocalUrl}`);
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
			throw new ConfigError('YOAL_CONTROL_LOCAL_URL must be http or https');
	}

	return {
		controlUrl,
		controlSocket,
		controlLocalUrl,
		nodeToken,
		nodeId,
		dataDir,
		storageStateFile: optional(env, 'YOAL_STORAGE_STATE_FILE', '/etc/yoal/storage.json'),
		storageRequestFile: optional(env, 'YOAL_STORAGE_REQUEST_FILE', '/run/yoal/storage.request'),
		// Embedded at build time, never from env: an env file outlives the binary it described (D99).
		agentVersion: BUILD_VERSION,
		caddyAdminSocket: optional(env, 'YOAL_CADDY_ADMIN_SOCKET', '/var/lib/caddy/admin.sock'),
		caddyListen,
		ingressHealthDir: parseAbsolutePath(env, 'YOAL_INGRESS_HEALTH_DIR', '/run/yoal/health'),
		agentSocket: optional(env, 'YOAL_AGENT_SOCKET', '/run/yoal-agent/agent.sock'),
		caddyAccessLog: caddyAccessLog ? caddyAccessLog : null,
		cookieName,
		accessCookieName: optional(env, 'YOAL_ACCESS_COOKIE_NAME', '__yoal_a'),
		accessJwtSecret: optionalValue(env, 'YOAL_ACCESS_JWT_SECRET'),
		// 0 disables the positive cache (the short negative cache then expires at once too).
		accessCacheMs: parseIntegerEnv(env, 'YOAL_ACCESS_CACHE_MS', 15_000, 0, 3_600_000),
		insecureHttp,
		tls,
		acmeEmail,
		acmeCa: optionalValue(env, 'YOAL_ACME_CA'),
		cloudflareApiToken:
			optionalValue(env, 'YOAL_CLOUDFLARE_API_TOKEN') ??
			readSecretFile(optionalValue(env, 'YOAL_CLOUDFLARE_API_TOKEN_FILE')),
		contentDomain: parseContentDomain(env.YOAL_CONTENT_DOMAIN),
		platformHost: parseContentDomain(env.YOAL_PLATFORM_HOST),
		platformUpstream: optional(env, 'YOAL_PLATFORM_UPSTREAM', 'unix//run/yoal/control.sock'),
		certProbe: parseCertProbe(env.YOAL_CERT_PROBE_ADDR, caddyListen, tls),
		certProbeOff: ['off', '0', 'false'].includes(env.YOAL_CERT_PROBE_ADDR?.trim() ?? ''),
		helperSocket: parseAbsolutePath(env, 'YOAL_HELPER_SOCKET', '/run/yoal-helper/helper.sock'),
		workloadSliceMb: parseIntegerEnv(env, 'YOAL_WORKLOAD_SLICE_MB', 1024, 32, 1_048_576),
		workloadSocketDir: parseAbsolutePath(
			env,
			'YOAL_WORKLOAD_SOCKET_DIR',
			'/run/yoal-workloads',
		),
		workloadHealthTimeoutMs: parseIntegerEnv(
			env,
			'YOAL_WORKLOAD_HEALTH_TIMEOUT_MS',
			30_000,
			1_000,
			600_000,
		),
		// Fixed: the agent renders the same port into every function's Analytics Engine sink, so
		// an environment override here would silently diverge from that config.
		functionAnalyticsPort: FUNCTION_ANALYTICS_PORT,
		logDrain: parseBooleanValue(env.YOAL_LOG_DRAIN) ?? true,
		logDrainIntervalMs: parseIntegerEnv(env, 'YOAL_LOG_DRAIN_INTERVAL_MS', 2_000, 500, 60_000),
		platformLogDrain: parseFeatureFlagValue(env[featureEnvKey('PLATFORM_LOGS')]) ?? FEATURE_FLAGS.PLATFORM_LOGS.default,
		// HA-PLAN H28: the disk spool replaces the in-memory 5,000-bucket cap. Both bounds apply.
		telemetrySpoolBuckets: parseIntegerEnv(env, 'YOAL_TELEMETRY_SPOOL_BUCKETS', 5_000, 100, 1_000_000),
		telemetrySpoolBytes: parseIntegerEnv(env, 'YOAL_TELEMETRY_SPOOL_BYTES', 32 * 1024 * 1024, 1_048_576, 4 * 1024 * 1024 * 1024),
		edgeRequestLogs: featureFlag(env, 'EDGE_REQUEST_LOGS'),
		otlpLogs: featureFlag(env, 'OTLP_LOGS'),
	};
}

/** A registered `YOAL_FEATURE_<NAME>` flag from this process's env; unset or malformed keeps the default. */
function featureFlag(env: Env, name: FeatureName): boolean {
	return parseFeatureFlagValue(env[featureEnvKey(name)]) ?? FEATURE_FLAGS[name].default;
}

function isNotFound(error: unknown): boolean {
	return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}
