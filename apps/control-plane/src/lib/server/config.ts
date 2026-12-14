import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { building } from '$app/env';
import { parseFeatureFlags, parsePlatformObjectStoreKind, parseSmsRecipients, retiredFeatureFlagsSet } from '@yoal/contracts';
import { isSharedDomain } from './domains';
import { mcpCapableOrigin } from './mcp-origin';
import { loadLocalSettings } from './local-settings';

// Runtime config comes from the process environment (systemd EnvironmentFile / credentials in production).
const env = process.env;
// Dev servers only: settings saved from Platform → Platform backups / Notification channels (.data/platform-settings.json).
loadLocalSettings(env);

function required(name: string, devDefault?: string): string {
	// SvelteKit evaluates server modules while analysing the build; real values are only needed at runtime.
	if (building) return devDefault ?? `__build_placeholder_${name}__`;
	const value = env[name] ?? (env.NODE_ENV !== 'production' ? devDefault : undefined);
	if (!value) throw new Error(`Missing required environment variable ${name}`);
	return value;
}

/** Public origin of the platform domain (dashboard, API, MCP, auth). */
export const platformOrigin = required('YOAL_PLATFORM_ORIGIN', 'http://localhost:5173').replace(
	/\/$/,
	''
);

/** Domain deployed sites are served from (D34: `examplecloud.com`). */
export const contentDomain = required('YOAL_CONTENT_DOMAIN', 'localhost');

/**
 * Shared-domain mode (DESIGN §5, D19): content is same-site with the dashboard, so the dashboard
 * shows a persistent warning. One definition for the dashboard and the setup status endpoint.
 */
export const sharedDomain = (() => {
	try {
		return isSharedDomain(new URL(platformOrigin).hostname, contentDomain);
	} catch {
		return false; // build-time placeholders
	}
})();

/** MCP needs an HTTPS (or loopback) origin; see mcp-origin.ts. */
export const mcpAvailable = mcpCapableOrigin(platformOrigin);

/**
 * Canonical MCP protected-resource URL; tokens are audience-bound to it. Without MCP it is the
 * HTTPS form of the same URL: a placeholder that lets the OAuth provider load (it serves sign-in
 * for the dashboard too) while `/mcp` answers 404, so no token can ever be bound to it.
 */
export const mcpResource = mcpAvailable
	? `${platformOrigin}/mcp`
	: `${platformOrigin.replace(/^http:/, 'https:')}/mcp`;

export const dataDir = required('YOAL_DATA_DIR', '.data');

export const authSecret = required(
	'BETTER_AUTH_SECRET',
	'dev-only-insecure-secret-change-me-0123456789'
);

/**
 * Development/test mode: open sign-up (including public email+password sign-up) and no owner
 * second factor, so local development and the e2e suites can sign in headlessly. Password sign-in
 * itself is always available (D103). Refused in production.
 */
export const devPasswordLogin = env.YOAL_DEV_PASSWORD_LOGIN === '1';
if (devPasswordLogin && env.NODE_ENV === 'production')
	throw new Error('YOAL_DEV_PASSWORD_LOGIN must not be enabled in production');

/** Allow legacy Dynamic Client Registration alongside CIMD for older MCP clients. */
export const allowDcr = (env.YOAL_MCP_ALLOW_DCR ?? '1') === '1';

export const github =
	env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET
		? { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET }
		: undefined;

/**
 * "Sign in with GitLab" (docs/FORGES.md §8, D178): an OAuth application on gitlab.com or a
 * self-managed instance (`GITLAB_ISSUER`, e.g. https://gitlab.example.com), redirect URI
 * `<origin>/api/auth/callback/gitlab`, scopes `read_user`.
 */
export const gitlab =
	env.GITLAB_CLIENT_ID && env.GITLAB_CLIENT_SECRET
		? {
				clientId: env.GITLAB_CLIENT_ID,
				clientSecret: env.GITLAB_CLIENT_SECRET,
				...(env.GITLAB_ISSUER ? { issuer: env.GITLAB_ISSUER.replace(/\/+$/, '') } : {})
			}
		: undefined;

export const smtp = env.YOAL_SMTP_HOST
	? {
			host: env.YOAL_SMTP_HOST,
			port: Number(env.YOAL_SMTP_PORT ?? 587),
			user: env.YOAL_SMTP_USER ?? '',
			password: env.YOAL_SMTP_PASSWORD ?? '',
			from: env.YOAL_SMTP_FROM ?? `Yoal <noreply@${contentDomain}>`,
			secure: env.YOAL_SMTP_SECURE === '1'
		}
	: undefined;

/** `YOAL_OBJECT_STORE`: `local`, `r2`, or an HA-PLAN W3 backend (`azure`, `gcs`). */
export const objectStoreKind = parsePlatformObjectStoreKind(env.YOAL_OBJECT_STORE);
if (!objectStoreKind && !building)
	throw new Error('YOAL_OBJECT_STORE must be one of local, r2, azure or gcs.');
export const objectStoreSecret =
	env.YOAL_OBJECT_STORE_SECRET ?? env.BETTER_AUTH_SECRET ?? 'dev-object-store-secret-change-me';
export const siteCookieSecret =
	env.YOAL_SITE_COOKIE_SECRET ?? env.BETTER_AUTH_SECRET ?? 'dev-site-cookie-secret-change-me';

/** 32-byte master key for envelope encryption; systemd-creds supplies this in production. */
const masterKeySource =
	env.YOAL_MASTER_KEY ??
	(env.YOAL_MASTER_KEY_FILE ? readFileSync(env.YOAL_MASTER_KEY_FILE, 'utf8').trim() : undefined);
export const masterKey: Uint8Array = masterKeySource
	? Buffer.from(masterKeySource, 'base64')
	: createHash('sha256').update(`dev-master:${authSecret}`).digest();
if (masterKey.byteLength !== 32) throw new Error('YOAL_MASTER_KEY must be 32 bytes (base64).');

export const edgeNodeId = env.YOAL_EDGE_NODE_ID || undefined;

/**
 * Where the control plane reaches the edge's internal S3 gateway (D82). Defaults to
 * `http://127.0.0.1:8081`; `YOAL_STORAGE_GATEWAY_URL` is for a dev control plane that does not share
 * a host with the edge Caddy (point it at a node's Caddy listener).
 */
export const storageGatewayPort = Number(env.YOAL_STORAGE_GATEWAY_PORT) || undefined;
export const storageGatewayUrl = env.YOAL_STORAGE_GATEWAY_URL?.replace(/\/+$/, '') || undefined;
export const webhookUrl = env.YOAL_ALERT_WEBHOOK;
/** Optional: signs the generic alert webhook (`X-Yoal-Signature`, docs/ALERTS.md §3). */
export const webhookSecret = env.YOAL_ALERT_WEBHOOK_SECRET || undefined;
export const alertEmail = env.YOAL_ALERT_EMAIL;

/** Twilio (Platform → Notification channels → SMS); SMS alerts need both this and `alertSms`. */
export const twilio =
	env.YOAL_TWILIO_ACCOUNT_SID && env.YOAL_TWILIO_AUTH_TOKEN && env.YOAL_TWILIO_FROM
		? {
				accountSid: env.YOAL_TWILIO_ACCOUNT_SID,
				authToken: env.YOAL_TWILIO_AUTH_TOKEN,
				from: env.YOAL_TWILIO_FROM
			}
		: undefined;
export const alertSms = parseSmsRecipients(env.YOAL_ALERT_SMS);

/**
 * The installer's one-time setup token (docs/OPS.md §2.1, D102). Unset in development: the control
 * plane then keeps its own token in the data directory (see setup.ts).
 */
export const setupTokenFile =
	env.YOAL_SETUP_TOKEN_FILE ??
	(env.NODE_ENV === 'production' ? '/etc/yoal/setup-token' : undefined);

/** Escape hatch for local development; production is invite-only (D10). */
export const openSignup = env.YOAL_OPEN_SIGNUP === '1' || devPasswordLogin;

/**
 * Feature flags read once at startup from `YOAL_FEATURE_*` (docs/OPS.md §2.5). The same resolved
 * values are exposed by `/api/setup/status`; secrets are never involved.
 */
export const features = parseFeatureFlags(env);

// A retired flag (for example YOAL_FEATURE_DB_CONSOLE after D96) is ignored; say so once.
if (!building) {
	for (const flag of retiredFeatureFlagsSet(env))
		console.warn(`[config] ${flag.env} is no longer used and is ignored. ${flag.reason}`);
}

// HA-PLAN W3: a non-`r2` platform store is opt-in, so a typo in YOAL_OBJECT_STORE never selects it.
if (!building && objectStoreKind === 'azure' && !features.OBJECT_STORE_AZURE)
	throw new Error('YOAL_OBJECT_STORE=azure needs YOAL_FEATURE_OBJECT_STORE_AZURE=1.');
if (!building && objectStoreKind === 'gcs' && !features.OBJECT_STORE_GCS)
	throw new Error('YOAL_OBJECT_STORE=gcs needs YOAL_FEATURE_OBJECT_STORE_GCS=1.');

export const r2 =
	objectStoreKind === 'r2'
		? {
				// Only derives an R2 endpoint: any other S3 store sets R2_ENDPOINT and needs no account id.
				accountId: env.R2_ENDPOINT ? (env.R2_ACCOUNT_ID ?? '') : required('R2_ACCOUNT_ID'),
				bucket: required('R2_BUCKET'),
				accessKeyId: required('R2_ACCESS_KEY_ID'),
				secretAccessKey: required('R2_SECRET_ACCESS_KEY'),
				// W3 additive options; the defaults reproduce today's `auto` region and path-style addressing.
				region: env.R2_REGION || 'auto',
				forcePathStyle: env.R2_PATH_STYLE === undefined ? undefined : env.R2_PATH_STYLE !== '0',
				endpoint: env.R2_ENDPOINT
			}
		: undefined;

/** Azure Blob platform store (`YOAL_OBJECT_STORE=azure`, `YOAL_FEATURE_OBJECT_STORE_AZURE=1`). */
export const azureStore =
	objectStoreKind === 'azure'
		? {
				account: required('YOAL_AZURE_ACCOUNT'),
				container: required('YOAL_AZURE_CONTAINER'),
				accountKey: env.YOAL_AZURE_ACCOUNT_KEY,
				sasToken: env.YOAL_AZURE_SAS_TOKEN,
				endpoint: env.YOAL_AZURE_ENDPOINT
			}
		: undefined;

/** GCS platform store (`YOAL_OBJECT_STORE=gcs`, `YOAL_FEATURE_OBJECT_STORE_GCS=1`). */
export const gcsStore =
	objectStoreKind === 'gcs'
		? {
				bucket: required('YOAL_GCS_BUCKET'),
				// A path, like other Yoal secrets; read by core's config when the store is built.
				credentialsFile: env.YOAL_GCS_CREDENTIALS_FILE,
				endpoint: env.YOAL_GCS_ENDPOINT
			}
		: undefined;

/**
 * The optional ClickHouse telemetry store (D101, docs/OPS.md §3.6). Installing it (installer
 * prompt, or Platform → Telemetry & metrics) writes these to yoal.env; without them telemetry reports "not
 * installed". A dev server uses `bun run dev:clickhouse` (127.0.0.1:18123, fixed dev passwords)
 * once that has created `.data/clickhouse`, so a plain dev server stays as light as a default host.
 */
const devClickHouse =
	env.NODE_ENV !== 'production' &&
	!env.YOAL_CLICKHOUSE_URL &&
	existsSync(join(dataDir, 'clickhouse'));
export const clickhouseEnv: Record<string, string | undefined> = devClickHouse
	? {
			YOAL_CLICKHOUSE_URL: 'http://127.0.0.1:18123',
			YOAL_CLICKHOUSE_USER: 'yoal',
			YOAL_CLICKHOUSE_PASSWORD: 'yoal-dev',
			YOAL_CLICKHOUSE_READER_USER: 'yoal_reader',
			YOAL_CLICKHOUSE_READER_PASSWORD: 'yoal-dev-reader',
			YOAL_CLICKHOUSE_DATABASE: 'yoal'
		}
	: env;
