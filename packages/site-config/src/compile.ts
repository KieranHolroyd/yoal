import { compilePattern, compileTarget, type HeaderRule, type Redirect, type SiteConfig } from './parse.ts';
import { INGRESS_HEALTH_PATH, ingressHealthWords, type AccessMode } from '@yoal/contracts';
import { errorPageHandler } from './error-pages.ts';

/** Structural Caddy JSON — intentionally loose; the agent validates with Caddy itself. */
export type CaddyHandler = Record<string, unknown>;
export interface CaddyRoute {
	'@id'?: string;
	match?: unknown[];
	handle?: CaddyHandler[];
	terminal?: boolean;
}

export interface SiteCompileInput {
	host: string;
	projectId: string;
	/** Deployment id makes route ids unique when production and previews share a project. */
	deploymentId?: string;
	/** Absolute path of the active release symlink. */
	releasePath: string;
	/** Unix socket of the node agent's forward_auth endpoint, when access is protected. */
	agentSocket?: string | null;
	accessMode: AccessMode;
	site: SiteConfig;
	redirects: Redirect[];
	headers: HeaderRule[];
	/** Login URL on the platform domain. */
	loginUrl: string;
	/** Additional paths that must be cached immutably (hashed build output). */
	immutablePaths?: string[];
	/** Worker upstream (edge only); when present the edge proxies instead of serving files. */
	upstream?: string | null;
	/** Several worker upstreams for a multi-node replica set (C4). */
	upstreams?: string[];
	/** Health path for active checks across those upstreams. */
	healthPath?: string;
	/**
	 * HA-PLAN H25: the path active checks use to decide whether a copy takes traffic. Absent means
	 * `healthPath` (one path set is both, as today); `healthPath` itself stays liveness.
	 */
	readinessPath?: string;
	/**
	 * HA-PLAN H25: seconds Caddy keeps in-flight requests after an upstream leaves the list. Only
	 * rendered when the release phase renders it, so flag-off configs are unchanged.
	 */
	drainSeconds?: number;
	/** Seconds between active checks (cluster `replicas.healthIntervalSeconds`); 5 when absent. */
	healthIntervalSeconds?: number;
	/**
	 * The fleet's overlay CIDR, on a node that holds a copy of a spread app. An ingress probes the
	 * copy's `healthPath` through this node's Caddy with no session cookie, so on a protected site a
	 * GET or HEAD of exactly that path from an overlay address is answered before the access check,
	 * with the app's status for exactly that path and nothing else (F7). Null or absent: nothing is
	 * exempt.
	 */
	healthProbeCidr?: string | null;
}

const SECURITY_HEADERS = {
	'Strict-Transport-Security': ['max-age=63072000; includeSubDomains'],
	'X-Content-Type-Options': ['nosniff'],
	'Referrer-Policy': ['strict-origin-when-cross-origin'],
};

/** A whole number of seconds in 1–300; anything else (an older control plane) is Caddy's 5 s. */
function healthInterval(seconds: number | undefined): number {
	return seconds !== undefined && Number.isInteger(seconds) && seconds >= 1 && seconds <= 300 ? seconds : 5;
}

function headerHandler(set: Record<string, string[]>, extra?: Record<string, string[]>): CaddyHandler {
	return { handler: 'headers', response: { set: { ...set, ...extra } } };
}

/** A path Caddy's `path` matcher takes literally: no wildcard, escape, placeholder or space. */
const LITERAL_HEALTH_PATH = /^\/[A-Za-z0-9._~/-]*$/;
const IPV4_CIDR = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\/(?:3[0-2]|[12]?\d)$/;

/**
 * An ingress's active health probe of a copy on a protected site (F7). The probe has no session,
 * so it is answered before the access check, but only when method, exact path (Caddy's
 * case-insensitive `path` and a case-sensitive anchored regexp) and the resolved client address
 * (Caddy's `client_ip`: the peer unless a configured trusted proxy supplied it) all match.
 *
 * Matchers compare a cleaned path while `reverse_proxy` forwards the raw one, so `//healthz`,
 * `/admin/../healthz` or `/healthz?x=1` would match and still reach the app as sent. The upstream
 * request is therefore rewritten to exactly the health path with an empty query, and only the
 * upstream's status comes back: an empty body and none of its headers. What a caller in the
 * fleet learns is "this app's health path is up or down". Null (no exemption) when anything is
 * missing or not plainly literal.
 */
function healthProbeRoute(
	healthPath: string | undefined,
	cidr: string | null | undefined,
	upstreams: string[],
): CaddyRoute | null {
	if (!healthPath || !cidr || upstreams.length === 0) return null;
	if (!LITERAL_HEALTH_PATH.test(healthPath) || !IPV4_CIDR.test(cidr)) return null;
	const pattern = `^${healthPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`;
	return {
		match: [{ method: ['GET', 'HEAD'], path: [healthPath], path_regexp: { pattern }, client_ip: { ranges: [cidr] } }],
		terminal: true,
		handle: [
			// A `?` with nothing after it empties the query as well as replacing the path.
			{ handler: 'rewrite', uri: `${healthPath}?` },
			{
				handler: 'reverse_proxy',
				upstreams: upstreams.map((upstream) => ({ dial: upstream.replace(/^https?:\/\//, '') })),
				handle_response: [
					{ routes: [{ handle: [{ handler: 'static_response', status_code: '{http.reverse_proxy.status_code}' }] }] },
				],
			},
		],
	};
}

/** forward_auth against the local agent; the agent verifies the host-only HMAC cookie statelessly. */
function authRoute(agentSocket: string): CaddyRoute {
	return {
		handle: [
			{
				handler: 'reverse_proxy',
				upstreams: [{ dial: `unix/${agentSocket}` }],
				rewrite: { method: 'GET', uri: '/_yoal/verify' },
				headers: {
					request: {
						set: {
							'X-Forwarded-Uri': ['{http.request.uri}'],
							'X-Yoal-Project': ['{http.request.host}'],
						},
					},
				},
				handle_response: [
					{ match: { status_code: [2] }, routes: [{ handle: [{ handler: 'vars' }] }] },
				],
			},
		],
	};
}

function redirectRoute(redirect: Redirect): CaddyRoute {
	const compiled = compilePattern(redirect.from);
	const target = compileTarget(redirect.to);
	const hasPattern = compiled.groups.length > 0;
	const match = hasPattern
		? [{ path_regexp: { name: 'yoal_redirect', pattern: compiled.regex } }]
		: [{ path: [redirect.from] }];
	if (redirect.status === 200) {
		return { match, handle: [{ handler: 'rewrite', uri: target }] };
	}
	if (redirect.status >= 300 && redirect.status < 400) {
		return {
			match,
			handle: [
				{
					handler: 'static_response',
					status_code: redirect.status,
					headers: { Location: [target] },
				},
			],
		};
	}
	// 404/410/451: terminate with the requested status instead of redirecting.
	return { match, handle: [{ handler: 'static_response', status_code: redirect.status, body: '' }] };
}

function headersRoute(rule: HeaderRule, privateCache: boolean): CaddyRoute {
	const set: Record<string, string[]> = {};
	for (const [name, value] of Object.entries(rule.headers))
		set[name] = [privateCache && name.toLowerCase() === 'cache-control' ? privateCacheControl(value) : value];
	const match = rule.path.includes('*')
		? [{ path: [rule.path] }]
		: [{ path: [rule.path] }];
	return { match, handle: [headerHandler(set)] };
}

function trailingSlashRoutes(site: SiteConfig): CaddyRoute[] {
	if (site.trailingSlash === 'ignore') return [];
	if (site.trailingSlash === 'always') {
		return [
			{
				match: [
					{
						path_regexp: { name: 'yoal_no_slash', pattern: '^(?P<path>.*[^/])$' },
						not: [{ path_regexp: { pattern: '\\.[a-zA-Z0-9]{1,8}$' } }],
					},
				],
				// `uri.path` + `prefixed_query` keeps `/docs?x=1` → `/docs/?x=1` (not `/docs?x=1/`).
				handle: [
					{
						handler: 'redir',
						to: '{http.request.uri.path}/{http.request.uri.prefixed_query}',
						status_code: 308,
					},
				],
			},
		];
	}
	return [
		{
			match: [{ path_regexp: { name: 'yoal_slash', pattern: '^(?P<path>.+)/$' } }],
			handle: [
				{
					handler: 'redir',
					to: '{http.regexp.yoal_slash.path}{http.request.uri.prefixed_query}',
					status_code: 308,
				},
			],
		},
	];
}

const HASHED_EXTENSIONS = 'js|mjs|css|woff2?|ttf|otf|png|jpe?g|gif|svg|webp|avif|ico|map';

/**
 * Hashed build output, cached for a year (DESIGN §4.1). Only names that actually carry a content
 * hash qualify: `name.<hex>.ext` (webpack-style) anywhere, and Vite/Rollup's `name-<8 chars>.ext`
 * under `/assets/` and `/_astro/`. A plain `/assets/logo.png` must not be pinned for a year.
 */
const HASHED_PATTERNS = [
	`\\.[a-f0-9]{8,}\\.(?:${HASHED_EXTENSIONS})$`,
	`^/(?:assets|_astro)/(?:.*/)?[^/]+[-.][A-Za-z0-9_-]{8}\\.(?:${HASHED_EXTENSIONS})$`,
];

/**
 * Cache policy. Protected sites keep `private` on every response (DESIGN §6.4) so a shared cache
 * never stores content that sits behind forward_auth.
 */
function cacheRoutes(immutablePaths: string[], privateCache: boolean): CaddyRoute[] {
	const scope = privateCache ? 'private' : 'public';
	const immutable = headerHandler({ 'Cache-Control': [`${scope}, max-age=31536000, immutable`] });
	return [
		{ match: [{ path: ['/_app/immutable/*', ...immutablePaths] }], handle: [immutable] },
		...HASHED_PATTERNS.map((pattern) => ({ match: [{ path_regexp: { pattern } }], handle: [immutable] })),
		{
			match: [{ path: ['/', '*.html'] }],
			handle: [headerHandler({ 'Cache-Control': [privateCache ? 'private, no-cache' : 'no-cache'] })],
		},
	];
}

/** On protected sites a `_headers` Cache-Control may tune lifetime but never make content public. */
function privateCacheControl(value: string): string {
	const directives = value
		.split(',')
		.map((part) => part.trim())
		.filter((part) => part && !/^(?:public|private)$/i.test(part) && !/^s-maxage=/i.test(part));
	return ['private', ...directives].join(', ');
}

/** A single host's route: auth → security/custom headers → redirects → rewrites → files → 404. */
export function compileSiteRoute(input: SiteCompileInput): CaddyRoute {
	const protectedSite = input.accessMode !== 'public';
	const routes: CaddyRoute[] = [];

	const upstreams = input.upstreams?.length ? input.upstreams : input.upstream ? [input.upstream] : [];
	const readinessPath = input.readinessPath ?? input.healthPath;
	if (protectedSite && input.agentSocket) {
		const probe = healthProbeRoute(readinessPath, input.healthProbeCidr, upstreams);
		if (probe) routes.push(probe);
		routes.push(authRoute(input.agentSocket));
	}

	routes.push({
		handle: [
			headerHandler(
				SECURITY_HEADERS,
				protectedSite
					? { 'X-Robots-Tag': ['noindex'], 'Cache-Control': ['private'] }
					: undefined,
			),
		],
	});

	for (const redirect of input.redirects) routes.push(redirectRoute(redirect));
	routes.push(...trailingSlashRoutes(input.site));

	if (input.site.cleanUrls) {
		routes.push({
			match: [
				{
					file: {
						try_files: ['{http.request.uri}.html', '{http.request.uri}/index.html'],
						try_policy: 'first_exist',
					},
				},
			],
			handle: [{ handler: 'rewrite', uri: '{http.matchers.file.relative}' }],
		});
	}

	if (input.site.spa) {
		routes.push({
			match: [
				{
					not: [
						{ path_regexp: { pattern: '\\.[a-zA-Z0-9]{1,8}$' } },
						{ path: ['/_app/*', '/assets/*'] },
					],
				},
			],
			handle: [{ handler: 'rewrite', uri: '/index.html' }],
		});
	}

	routes.push(...cacheRoutes(input.immutablePaths ?? [], protectedSite));
	// Site `_headers` come after the defaults so they can override cache policy for a path.
	for (const rule of input.headers) routes.push(headersRoute(rule, protectedSite));

	if (upstreams.length > 0) {
		// Homelab/worker placement: the edge terminates TLS and proxies over WireGuard. If the
		// worker is unreachable, serve a branded 503 with Retry-After instead of a bare error.
		const balanced = Boolean(input.upstreams && input.upstreams.length > 1);
		// HA-PLAN H25: readiness gates traffic. `healthPath` stays liveness, so a single copy with a
		// readiness path is checked too (a failed check empties the upstream set and Caddy serves
		// the branded 503); the older multi-upstream routes keep their health path as before.
		const checkedPath = input.readinessPath ?? input.healthPath;
		const healthChecks = checkedPath && (balanced || input.readinessPath)
			? {
				active: input.readinessPath
					? {
						uri: checkedPath,
						interval: `${healthInterval(input.healthIntervalSeconds)}s`,
						timeout: '2s',
						// Two passes rejoin, three failures eject (CLUSTERING §8.6).
						passes: 2,
						fails: 3,
						// Caddy probes with the dial address as Host unless told otherwise. A copy on
						// another node sits behind that node's Caddy, which routes by Host, so the
						// probe must carry the route's host just as a proxied request does (Caddy
						// keeps the client's Host on proxied requests by default).
						headers: { Host: [input.host] },
					}
					: {
						uri: checkedPath,
						interval: `${healthInterval(input.healthIntervalSeconds)}s`,
						headers: { Host: [input.host] },
					},
				passive: { fail_duration: '30s' },
			}
			: null;
		routes.push({
			handle: [
				{
					handler: 'reverse_proxy',
					upstreams: upstreams.map((upstream) => ({ dial: upstream.replace(/^https?:\/\//, '') })),
					// JSON config field names, not the Caddyfile's `lb_policy`/`health_uri`: Caddy
					// refuses unknown fields, and one bad route fails the node's whole config load.
					...(balanced
						? {
							// A copy that refuses the connection (it is restarting, or its node just went) is
							// retried on another copy instead of failing the request (SCALING §4).
							load_balancing: { selection_policy: { policy: 'least_conn' }, try_duration: '3s', try_interval: '250ms' },
						}
						: {}),
					...(healthChecks ? { health_checks: healthChecks } : {}),
					// HA-PLAN H25 "Caddy timeouts": the ingress→copy hop gets the documented bounds
					// when the release phase renders readiness/drain, so nothing waits forever on a
					// wedged copy and long AI requests still finish.
					...(input.readinessPath !== undefined || input.drainSeconds !== undefined
						? {
							transport: {
								protocol: 'http',
								dial_timeout: '5s',
								response_header_timeout: '5m',
								// Caddy's JSON name; the Caddyfile's `keepalive` is an unknown field here.
								keep_alive: { idle_timeout: '30s' },
							},
						}
						: {}),
					// A copy leaves the upstream list one desired-state version before it restarts;
					// this keeps long-lived streams alive for the drain window after that removal.
					...(input.drainSeconds !== undefined && input.drainSeconds > 0
						? { stream_close_delay: `${input.drainSeconds}s` }
						: {}),
					headers: { request: { set: { 'X-Forwarded-Host': ['{http.request.host}'] } } },
					handle_response: [
						{
							match: { status_code: [502, 503, 504] },
							routes: [
								{ handle: [errorPageHandler('unavailable', 503, { 'Retry-After': ['30'] })] },
							],
						},
					],
				},
			],
		});
	} else {
		routes.push({
			handle: [
				{
					handler: 'file_server',
					root: input.releasePath,
					precompressed: { br: {}, gzip: {} },
					precompressed_order: ['br', 'gzip'],
				},
			],
		});
	}

	return {
		'@id': `site:${input.projectId}:${input.deploymentId ?? input.host}:${input.host}`,
		match: [{ host: [input.host] }],
		terminal: true,
		handle: [{ handler: 'subroute', routes }],
	};
}

/**
 * Per-site branded 404. Caddy keeps one error-route set per server, so these are merged into
 * `errors.routes` and matched by host.
 */
export function compileErrorRoute(host: string, releasePath: string, notFound: string | null): CaddyRoute | null {
	if (!notFound) return null;
	const safe = notFound.replace(/^\/+/, '');
	return {
		'@id': `error:${host}`,
		// Only a genuine 404 gets the site's page. Any other error (e.g. the forward_auth agent is
		// unreachable) must not fall back to serving files, so protected sites fail closed.
		match: [{ host: [host], expression: '{http.error.status_code} in [404]' }],
		handle: [
			{ handler: 'rewrite', uri: `/${safe}` },
			{
				handler: 'file_server',
				root: releasePath,
				precompressed: { br: {}, gzip: {} },
				precompressed_order: ['br', 'gzip'],
			},
		],
	};
}

/**
 * Worker-placed site whose upstream cannot be reached (homelab offline, DESIGN §9). A dial
 * failure is a Caddy error, not an upstream response, so `handle_response` never sees it; the
 * branded 503 has to come from the server's error routes.
 */
export function compileUnavailableRoute(host: string): CaddyRoute {
	return {
		'@id': `unavailable:${host}`,
		match: [{ host: [host] }],
		handle: [errorPageHandler('unavailable', 503, { 'Retry-After': ['30'] })],
	};
}

/**
 * Default page for a project that exists but has never been deployed (created in the dashboard,
 * nothing pushed yet). It answers `200` at the project's production host until the first
 * production deployment replaces it, so a new project shows something better than "No site here".
 */
export function compileAwaitingDeployRoute(host: string, dashboardUrl?: string): CaddyRoute {
	return {
		'@id': `awaiting-deploy:${host}`,
		match: [{ host: [host] }],
		terminal: true,
		handle: [errorPageHandler('awaiting-deploy', 200, {}, dashboardUrl ? { dashboardUrl } : {})],
	};
}

/**
 * Server-wide error pages, after the per-host ones. A site without its own 404 page gets a
 * branded one; anything else (forward_auth agent unreachable, the platform upstream down, a
 * file_server failure) gets a generic page carrying Caddy's status and error id. Neither ever
 * serves site files, so protected sites still fail closed.
 */
export function compileFallbackErrorRoutes(): CaddyRoute[] {
	return [
		{
			'@id': 'error-fallback:404',
			match: [{ expression: '{http.error.status_code} == 404' }],
			handle: [errorPageHandler('not-found', 404)],
		},
		{
			'@id': 'error-fallback',
			handle: [errorPageHandler('error', '{http.error.status_code}')],
		},
	];
}

export interface IngressProtectionOptions {
	/** `ingress.proxyProtocol`: the listener wrapper a balancer in front speaks. */
	proxyProtocol: 'off' | 'v1' | 'v2';
	/** `ingress.trustedProxies`: CIDRs whose forwarded client address is believed. */
	trustedProxies: string[];
	/** The plain-HTTP listener an L4 balancer probes (H19). */
	healthPort: number;
	/** Agent-owned directory of state files the health routes stat (no reload to flip them). */
	healthDir: string;
	/** Whether the content server terminates TLS (Caddy's `tls` listener wrapper). */
	tls: boolean;
	/** `ingress.drainSeconds`, also the Caddy grace period floor. */
	drainSeconds: number;
}

/** Path under `healthDir` holding the one state the endpoint reports. */
export function ingressHealthStatePath(healthDir: string, word: string): string {
	const dir = healthDir.trim().replace(/\/+$/, '');
	if (!dir.startsWith('/') || /\s/.test(dir)) throw new Error(`healthDir must be an absolute path, got "${healthDir}"`);
	return `${dir}/${word}`;
}

/** Every answer is 16 bytes: one word, space-padded, newline. Same size in every state (H19 §10). */
export function ingressHealthBody(word: string): string {
	return `${word.padEnd(15, ' ')}\n`;
}

function healthFileMatcher(path: string): Record<string, unknown> {
	return { file: { root: '/', try_files: [path] } };
}

function healthAnswer(status: number, word: string): CaddyHandler {
	return {
		handler: 'static_response',
		status_code: status,
		headers: { 'Content-Type': ['text/plain'], 'Cache-Control': ['no-store'] },
		body: ingressHealthBody(word),
	};
}

/**
 * `GET /.well-known/yoal/health` (HA-PLAN H19). Terminal and ahead of every host route, so it
 * answers for any Host (a balancer probe sends the node address or nothing). Order: draining,
 * then one file per reason the agent wrote, then `ready`; no file at all is `caddy` because the
 * agent has not confirmed a Caddy config yet. The body is a single word, never a version, host or
 * topology. `@id` is per server because Caddy refuses duplicates at load.
 */
export function compileIngressHealthRoute(server: string, healthDir: string): CaddyRoute {
	const reason = (word: string) => ({
		match: [healthFileMatcher(ingressHealthStatePath(healthDir, word))],
		handle: [healthAnswer(503, word)],
		terminal: true,
	});
	return {
		'@id': `yoal-health:${server}`,
		match: [{ path: [INGRESS_HEALTH_PATH] }],
		terminal: true,
		handle: [
			// Probes are not traffic: keep them out of the access log's analytics buckets.
			{ handler: 'vars', log_skip: true },
			{
				handler: 'subroute',
				routes: [
					// Drop `Server: Caddy` so the answer names no software (H19 §10).
					{ handle: [{ handler: 'headers', response: { delete: ['Server'] } }] },
					reason(ingressHealthWords.draining),
					reason(ingressHealthWords.caddy),
					reason(ingressHealthWords['desired-state']),
					reason(ingressHealthWords.releases),
					reason(ingressHealthWords.certificates),
					{
						match: [{ not: [healthFileMatcher(ingressHealthStatePath(healthDir, ingressHealthWords.ok))] }],
						handle: [healthAnswer(503, ingressHealthWords.caddy)],
						terminal: true,
					},
					{ handle: [healthAnswer(200, ingressHealthWords.ok)] },
				],
			},
		],
	};
}

/**
 * While draining, every response closes its connection (`Connection: close`; Go's HTTP/2 server
 * turns it into GOAWAY), so keep-alive clients move to another ingress before Caddy stops instead
 * of racing the final close. Non-terminal: it only adds a header.
 */
export function compileIngressDrainCloseRoute(server: string, healthDir: string): CaddyRoute {
	return {
		'@id': `yoal-drain-close:${server}`,
		match: [healthFileMatcher(ingressHealthStatePath(healthDir, ingressHealthWords.draining))],
		handle: [{ handler: 'headers', response: { set: { Connection: ['close'] } } }],
	};
}

const IPV4_PROXY_CIDR = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\/(?:3[0-2]|[12]?\d)$/;
const IPV6_PROXY_CIDR = /^[0-9a-fA-F:]+\/(?:12[0-8]|1[01]\d|[1-9]?\d)$/;

/** Fail at render time, not with a Caddy config that refuses to load for the whole node. */
function assertTrustedProxies(values: readonly string[]): string[] {
	for (const value of values)
		if (!IPV4_PROXY_CIDR.test(value) && !IPV6_PROXY_CIDR.test(value))
			throw new Error(`ingress.trustedProxies must be CIDR ranges, got "${value}"`);
	return [...values];
}

function proxyWrappers(options: IngressProtectionOptions): Record<string, unknown>[] {
	if (options.proxyProtocol === 'off' || options.trustedProxies.length === 0) return [];
	return [
		{
			wrapper: 'proxy_protocol',
			timeout: '5s',
			// Read a header only from the balancer; from anyone else read it and discard it, so a
			// direct probe (which carries no header) is still accepted (spike S9).
			allow: assertTrustedProxies(options.trustedProxies),
			fallback_policy: 'ignore',
		},
	];
}

function trustedProxyConfig(options: IngressProtectionOptions): Record<string, unknown> {
	if (options.trustedProxies.length === 0) return {};
	return {
		trusted_proxies: { source: 'static', ranges: assertTrustedProxies(options.trustedProxies) },
		client_ip_headers: ['X-Forwarded-For'],
		trusted_proxies_strict: 1,
	};
}

/**
 * Renders an ingress's health endpoint, lame-duck responses, PROXY protocol and trusted proxies
 * into a config from `compileCaddyConfig` (HA-PLAN H19, spike S9). Additive: a node without
 * `ingress` settings never calls it, so its config is byte-identical.
 */
export function compileIngressProtection(
	config: Record<string, unknown>,
	options: IngressProtectionOptions,
): Record<string, unknown> {
	if (!Number.isInteger(options.healthPort) || options.healthPort < 1 || options.healthPort > 65_535)
		throw new Error(`ingress.healthPort must be a port number, got ${options.healthPort}`);
	if (options.healthPort === 80 || options.healthPort === 443)
		throw new Error(`ingress.healthPort must not take the public listener (80/443), got ${options.healthPort}`);
	const apps = config.apps as { http?: { servers?: Record<string, Record<string, unknown>>; grace_period?: string } } | undefined;
	const servers = apps?.http?.servers;
	if (!servers) throw new Error('compileIngressProtection expects a config from compileCaddyConfig');
	const wrappers = proxyWrappers(options);
	const trusted = trustedProxyConfig(options);
	for (const name of ['content', 'http_redirect'] as const) {
		const server = servers[name];
		if (!server) continue;
		const listen = Array.isArray(server.listen) ? (server.listen as string[]) : [];
		if (listen.some((address) => address.endsWith(`:${options.healthPort}`)))
			throw new Error(`ingress.healthPort ${options.healthPort} is also a public listener; pick another port`);
		const existing = Array.isArray(server.routes) ? (server.routes as CaddyRoute[]) : [];
		server.routes = [
			compileIngressHealthRoute(name, options.healthDir),
			compileIngressDrainCloseRoute(name, options.healthDir),
			...existing,
		];
		Object.assign(server, trusted);
		if (wrappers.length > 0)
			server.listener_wrappers = name === 'content' && options.tls ? [...wrappers, { wrapper: 'tls' }] : wrappers;
	}
	// The dedicated plain-HTTP listener for L4 balancers. It answers the health path only.
	servers.ingress_health = {
		listen: [`:${options.healthPort}`],
		automatic_https: { disable: true },
		...(wrappers.length > 0 ? { listener_wrappers: wrappers } : {}),
		...trusted,
		routes: [compileIngressHealthRoute('ingress_health', options.healthDir)],
	};
	// `grace_period` is app-wide: in-flight requests get this long when a server stops or is
	// replaced. The lame duck already moved new traffic; this finishes what was in flight.
	if (apps?.http) apps.http.grace_period = `${Math.max(30, options.drainSeconds)}s`;
	return config;
}

export interface TlsOptions {
	/** ACME account email. */
	email: string;
	/** Cloudflare API token for DNS-01; without it, Caddy falls back to HTTP-01 (single host only). */
	cloudflareApiToken?: string;
	/** ACME directory URL (staging). */
	ca?: string;
	/** Names the policy covers, e.g. `*.example.com` and `example.com`. */
	subjects: string[];
	/** Redirect :80 to https. Default true. */
	httpRedirect?: boolean;
}

/** Wildcard certs via ACME DNS-01 (DESIGN §5, D8, D34). */
function tlsApp(tls: TlsOptions): Record<string, unknown> {
	const issuer: Record<string, unknown> = {
		module: 'acme',
		email: tls.email,
		...(tls.ca ? { ca: tls.ca } : {}),
	};
	if (tls.cloudflareApiToken) {
		issuer.challenges = {
			dns: { provider: { name: 'cloudflare', api_token: tls.cloudflareApiToken } },
		};
	}
	return {
		automation: {
			policies: [{ subjects: tls.subjects, issuers: [issuer] }],
		},
	};
}

/** Full Caddy HTTP app config. The agent applies all routes in a single PUT per reconcile. */
export function compileCaddyConfig(options: {
	listen: string[];
	/** Plain-HTTP listeners for the redirect server (default `[':80']` while TLS is on). */
	httpListen?: string[];
	sites: SiteCompileInput[];
	catchAllStatus?: number;
	tls?: TlsOptions;
	/** Serve plain HTTP on :80 only to redirect to HTTPS. */
	httpRedirect?: boolean;
	/** Platform dashboard/API/MCP route, preserved when the agent replaces the whole config. */
	platform?: {
		host: string;
		upstream: string;
		/** Control-node upstreams in preference order (W9); when present they replace `upstream`. */
		upstreams?: Array<{ dial: string; priority: number }>;
		/** Active health-check path for the platform route; `/readyz` when W9 renders the list. */
		healthUri?: string;
	};
	/** Always keep the content apex + wildcard in config so Caddy maintains the wildcard cert. */
	contentDomain?: string;
}): Record<string, unknown> {
	const routes = options.sites.map(compileSiteRoute);
	if (options.platform) {
		const upstream = options.platform.upstream.replace(/^https?:\/\//, '');
		const upstreams = options.platform.upstreams?.length
			? options.platform.upstreams
					.slice()
					.sort((a, b) => a.priority - b.priority)
					.map((entry) => ({ dial: entry.dial.replace(/^https?:\/\//, '') }))
			: [{ dial: upstream }];
		routes.unshift({
			'@id': 'platform',
			match: [{ host: [options.platform.host] }],
			terminal: true,
			handle: [
				{ handler: 'encode', encodings: { zstd: {}, gzip: {} } },
				{
					handler: 'reverse_proxy',
					upstreams,
					// The control list is ordered: the lease holder first. Health checks on /readyz
					// skip a fenced or dead control node within one interval (CLUSTERING §6.4).
					// Caddy's JSON names (`load_balancing.selection_policy`), never the Caddyfile's
					// `lb_policy`: an unknown field fails the node's whole config load.
					...(options.platform.upstreams?.length
						? {
								load_balancing: { selection_policy: { policy: 'first' } },
								health_checks: {
									active: {
										uri: options.platform.healthUri ?? '/readyz',
										interval: '5s',
										timeout: '3s',
										// A peer is reached through its node's Caddy, which routes by Host; without
										// this the probe carries the dial address and never matches the platform route.
										headers: { Host: [options.platform.host] },
									},
								},
							}
						: {}),
					headers: {
						request: {
							set: {
								'X-Forwarded-Host': ['{http.request.host}'],
								'X-Forwarded-Proto': ['{http.request.scheme}'],
							},
						},
					},
				},
			],
		});
	}
	const errorRoutes = options.sites
		.map((site) =>
			site.upstream
				? compileUnavailableRoute(site.host)
				: compileErrorRoute(
						site.host,
						site.releasePath,
						site.site.notFound ? site.site.notFound : site.site.spa ? '/index.html' : null,
					),
		)
		.filter((route): route is CaddyRoute => route !== null)
		.concat(compileFallbackErrorRoutes());

	const servers: Record<string, unknown> = {
		content: {
			listen: options.listen,
			...(options.tls ? {} : { automatic_https: { disable: true } }),
			routes: [
				...routes,
				...(options.contentDomain
					? [
							{
								'@id': 'content-placeholder',
								match: [{ host: [options.contentDomain, `*.${options.contentDomain}`] }],
								terminal: true,
								handle: [errorPageHandler('no-site', 404)],
							} satisfies CaddyRoute,
						]
					: []),
				{
					'@id': 'catch-all',
					handle: [errorPageHandler('unknown-host', options.catchAllStatus ?? 404)],
				},
			],
			errors: { routes: errorRoutes },
		},
	};

	if (options.tls && (options.tls.httpRedirect ?? true)) {
		const httpListen = options.httpListen ?? [':80'];
		if (httpListen.length > 0)
			servers.http_redirect = {
				listen: httpListen,
				routes: [
					{
						'@id': 'https-redirect',
						handle: [
							{
								handler: 'static_response',
								status_code: 308,
								headers: { Location: ['https://{http.request.host}{http.request.uri}'] },
							},
						],
					},
				],
			};
	}

	return {
		apps: {
			http: { servers },
			...(options.tls ? { tls: tlsApp(options.tls) } : {}),
		},
	};
}
