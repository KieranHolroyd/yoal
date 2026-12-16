/**
 * Org authentication policy (IAM.md I21, §4, §8.5).
 *
 * One row per organisation decides four things that sit above the four-role RBAC:
 *
 * - whether members must sign in through the org's identity provider (`require_sso`), with an
 *   explicit break-glass list of owners who keep password/passkey/TOTP;
 * - whether everyone in the org must prove a second factor (`require_2fa`). The owner gate in
 *   `second-factor-policy.ts` stays as a floor: turning this off never weakens it;
 * - which sign-in methods are offered (`allowed_methods`);
 * - session limits (`session_max_age`, `idle_timeout`) and an `ip_allowlist`;
 * - how tokens behave (D485–D487): the scope and lifetime of keys minted by `yoal login --web`,
 *   the per-key daily request limit, and whether MCP clients may get new grants or only read.
 *
 * The service is deliberately small: the enforcement lives in the control plane's request hook
 * (sessions) and Better Auth hooks (sign-in method), so this module only validates and stores the
 * policy. Reads are permission-checked; `forOrg` is the internal, unauthenticated read that the
 * hook needs before a principal exists.
 */
import { isPermission, permissionCatalog, roles, type Permission, type Principal } from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { ValidationError } from '../errors.ts';

/** The sign-in methods a policy can allow (IAM.md §8.5). */
export const AUTH_METHODS = ['password', 'passkey', 'github', 'gitlab', 'magic-link', 'sso'] as const;
export type AuthMethod = (typeof AUTH_METHODS)[number];

export const DEFAULT_ALLOWED_METHODS: readonly AuthMethod[] = [...AUTH_METHODS];

/** A session may live at most a year; an idle timeout at most 30 days. */
export const MAX_SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
export const MAX_IDLE_TIMEOUT_SECONDS = 30 * 24 * 60 * 60;
export const MIN_SESSION_LIMIT_SECONDS = 5 * 60;

/** CLI-login key scope (D485): the deployer preset, or the person's full current role. */
export const CLI_KEY_SCOPES = ['deployer', 'role'] as const;
export type CliKeyScope = (typeof CLI_KEY_SCOPES)[number];
export const DEFAULT_CLI_KEY_TTL_DAYS = 90;
export const MAX_CLI_KEY_TTL_DAYS = 365;

/** Requests a day per API key (D486). The default is what every key had before. */
export const DEFAULT_API_KEY_DAILY_LIMIT = 100_000;
export const MIN_API_KEY_DAILY_LIMIT = 100;
export const MAX_API_KEY_DAILY_LIMIT = 10_000_000;

/** MCP OAuth grant policy (D487). */
export const MCP_GRANT_POLICIES = ['allow', 'read-only', 'block'] as const;
export type McpGrantPolicy = (typeof MCP_GRANT_POLICIES)[number];

const MAX_ALLOWED_CIDRS = 64;
const MAX_BREAK_GLASS_USERS = 32;

export interface OrgAuthPolicy {
	orgId: string;
	requireSso: boolean;
	require2fa: boolean;
	allowedMethods: AuthMethod[];
	/** Seconds; `null` means no maximum age. */
	sessionMaxAge: number | null;
	/** Seconds; `null` means no idle timeout. */
	idleTimeout: number | null;
	ipAllowlist: string[];
	breakGlassUserIds: string[];
	/** Disable service accounts unused for 90 days on the daily sweep. Default off. */
	autoDisableUnusedServiceAccounts: boolean;
	/** What a `yoal login --web` key may do (D485). */
	cliKeyScope: CliKeyScope;
	/** Days a CLI-login key lives; 0 = no expiry (D485). */
	cliKeyTtlDays: number;
	/** Requests a day per API key minted in this org (D486). */
	apiKeyDailyLimit: number;
	/** New MCP OAuth grants: allowed, read-only, or blocked (D487). */
	mcpGrants: McpGrantPolicy;
	/** When `mcpGrants` last changed; a `block` refuses grants made after it. Server-set. */
	mcpGrantsChangedAt: number | null;
}

export type OrgAuthPolicyInput = Partial<
	Omit<OrgAuthPolicy, 'orgId' | 'mcpGrantsChangedAt'>
>;

interface AuthPolicyRow {
	org_id: string;
	require_sso: number;
	require_2fa: number;
	allowed_methods_json: string;
	session_max_age: number | null;
	idle_timeout: number | null;
	ip_allowlist_json: string;
	break_glass_user_ids_json: string;
	/** Absent on a database that has not run migration 0104 yet; read as off. */
	auto_disable_unused_service_accounts?: number;
	/** Absent before migration 0157; read as the defaults. */
	cli_key_scope?: string;
	cli_key_ttl_days?: number;
	api_key_daily_limit?: number;
	mcp_grants?: string;
	mcp_grants_changed_at?: number | null;
}

/** The defaults: no restrictions, every method. Missing rows read as this. */
export function defaultAuthPolicy(orgId: string): OrgAuthPolicy {
	return {
		orgId,
		requireSso: false,
		require2fa: false,
		allowedMethods: [...DEFAULT_ALLOWED_METHODS],
		sessionMaxAge: null,
		idleTimeout: null,
		ipAllowlist: [],
		breakGlassUserIds: [],
		autoDisableUnusedServiceAccounts: false,
		cliKeyScope: 'deployer',
		cliKeyTtlDays: DEFAULT_CLI_KEY_TTL_DAYS,
		apiKeyDailyLimit: DEFAULT_API_KEY_DAILY_LIMIT,
		mcpGrants: 'allow',
		mcpGrantsChangedAt: null,
	};
}

function wholeNumberIn(value: number, label: string, min: number, max: number): number {
	if (!Number.isInteger(value) || value < min || value > max)
		throw new ValidationError(`${label} must be a whole number from ${min} to ${max}.`);
	return value;
}

function isAuthMethod(value: unknown): value is AuthMethod {
	return typeof value === 'string' && (AUTH_METHODS as readonly string[]).includes(value);
}

function stringArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function parseMethods(raw: string): AuthMethod[] {
	try {
		const parsed = JSON.parse(raw) as unknown;
		const methods = stringArray(parsed).filter(isAuthMethod);
		return methods.length > 0 ? [...new Set(methods)] : [...DEFAULT_ALLOWED_METHODS];
	} catch {
		return [...DEFAULT_ALLOWED_METHODS];
	}
}

function parseStringList(raw: string): string[] {
	try {
		return stringArray(JSON.parse(raw) as unknown);
	} catch {
		return [];
	}
}

/** `true`, `1`, `10.0.0.0/8` and a bare IPv4 address, matching the access-key allowlists. */
export function isIpv4Cidr(value: string): boolean {
	const [address, prefix, ...rest] = value.trim().split('/');
	if (rest.length > 0 || !address) return false;
	const octets = address.split('.');
	if (octets.length !== 4) return false;
	for (const octet of octets) {
		if (!/^\d{1,3}$/.test(octet)) return false;
		const number = Number(octet);
		if (number < 0 || number > 255) return false;
	}
	if (prefix === undefined) return true;
	if (!/^\d{1,2}$/.test(prefix)) return false;
	const bits = Number(prefix);
	return bits >= 0 && bits <= 32;
}

function cleanCidrs(raw: readonly string[] | undefined): string[] {
	if (raw === undefined) return [];
	const out: string[] = [];
	for (const value of raw) {
		const cidr = value.trim();
		if (!cidr) continue;
		if (!isIpv4Cidr(cidr))
			throw new ValidationError(
				`"${value}" is not an IPv4 address or CIDR (for example 10.0.0.0/8).`
			);
		if (!out.includes(cidr)) out.push(cidr);
		if (out.length > MAX_ALLOWED_CIDRS)
			throw new ValidationError(`An auth policy allows at most ${MAX_ALLOWED_CIDRS} CIDRs.`);
	}
	return out;
}

function cleanMethods(raw: readonly string[] | undefined): AuthMethod[] {
	if (raw === undefined) return [...DEFAULT_ALLOWED_METHODS];
	const out: AuthMethod[] = [];
	for (const value of raw) {
		if (!isAuthMethod(value))
			throw new ValidationError(
				`"${value}" is not a sign-in method. Use ${AUTH_METHODS.join(', ')}.`
			);
		if (!out.includes(value)) out.push(value);
	}
	if (out.length === 0)
		throw new ValidationError('Keep at least one sign-in method, or members cannot sign in.');
	return out;
}

function cleanLimit(
	value: number | null | undefined,
	label: string,
	max: number,
	base: number | null
): number | null {
	if (value === undefined) return base;
	if (value === null || value === 0) return null;
	if (!Number.isInteger(value) || value < MIN_SESSION_LIMIT_SECONDS)
		throw new ValidationError(
			`${label} must be at least ${MIN_SESSION_LIMIT_SECONDS / 60} minutes in whole seconds.`
		);
	if (value > max)
		throw new ValidationError(`${label} is too long (maximum ${max / 86_400} days).`);
	return value;
}

/**
 * Validate and normalise an update against the current policy. Pure enough to unit-test: it throws
 * `ValidationError` for bad input and never touches the database.
 */
export function normalizeAuthPolicy(
	orgId: string,
	input: OrgAuthPolicyInput,
	base: OrgAuthPolicy = defaultAuthPolicy(orgId)
): OrgAuthPolicy {
	const requireSso = input.requireSso ?? base.requireSso;
	const require2fa = input.require2fa ?? base.require2fa;
	const allowedMethods = cleanMethods(input.allowedMethods ?? base.allowedMethods);
	const sessionMaxAge = cleanLimit(
		input.sessionMaxAge,
		'Session maximum age',
		MAX_SESSION_MAX_AGE_SECONDS,
		base.sessionMaxAge
	);
	const idleTimeout = cleanLimit(
		input.idleTimeout,
		'Idle timeout',
		MAX_IDLE_TIMEOUT_SECONDS,
		base.idleTimeout
	);
	if (sessionMaxAge !== null && idleTimeout !== null && idleTimeout > sessionMaxAge)
		throw new ValidationError('The idle timeout cannot be longer than the session maximum age.');

	const ipAllowlist = cleanCidrs(input.ipAllowlist ?? base.ipAllowlist);
	const breakGlassUserIds: string[] = [];
	for (const raw of input.breakGlassUserIds ?? base.breakGlassUserIds) {
		const id = raw.trim();
		if (!id) continue;
		if (!breakGlassUserIds.includes(id)) breakGlassUserIds.push(id);
		if (breakGlassUserIds.length > MAX_BREAK_GLASS_USERS)
			throw new ValidationError(
				`List at most ${MAX_BREAK_GLASS_USERS} break-glass owners.`
			);
	}
	if (requireSso && breakGlassUserIds.length === 0)
		throw new ValidationError(
			'Turning on required SSO needs at least one break-glass owner, or an IdP outage locks everyone out.'
		);
	const autoDisableUnusedServiceAccounts =
		input.autoDisableUnusedServiceAccounts ?? base.autoDisableUnusedServiceAccounts;
	const cliKeyScope = input.cliKeyScope ?? base.cliKeyScope;
	if (!(CLI_KEY_SCOPES as readonly string[]).includes(cliKeyScope))
		throw new ValidationError(`The CLI key scope must be ${CLI_KEY_SCOPES.join(' or ')}.`);
	const cliKeyTtlDays = wholeNumberIn(
		input.cliKeyTtlDays ?? base.cliKeyTtlDays,
		'The CLI key lifetime (days, 0 for no expiry)',
		0,
		MAX_CLI_KEY_TTL_DAYS
	);
	const apiKeyDailyLimit = wholeNumberIn(
		input.apiKeyDailyLimit ?? base.apiKeyDailyLimit,
		'The daily request limit per API key',
		MIN_API_KEY_DAILY_LIMIT,
		MAX_API_KEY_DAILY_LIMIT
	);
	const mcpGrants = input.mcpGrants ?? base.mcpGrants;
	if (!(MCP_GRANT_POLICIES as readonly string[]).includes(mcpGrants))
		throw new ValidationError(`The MCP grant policy must be ${MCP_GRANT_POLICIES.join(', ')}.`);

	return {
		orgId,
		requireSso,
		require2fa,
		allowedMethods,
		sessionMaxAge,
		idleTimeout,
		ipAllowlist,
		breakGlassUserIds,
		autoDisableUnusedServiceAccounts,
		cliKeyScope,
		cliKeyTtlDays,
		apiKeyDailyLimit,
		mcpGrants,
		mcpGrantsChangedAt: base.mcpGrantsChangedAt,
	};
}

/**
 * The scopes a `yoal login --web` key is minted with (D485): the deployer preset, or `undefined`
 * for "the person's full current role" (the old behaviour). Either way `granted ∩ role` applies on
 * every request, so a viewer's CLI key never gains deployer rights.
 */
export function cliKeyScopes(policy: Pick<OrgAuthPolicy, 'cliKeyScope'>): Permission[] | undefined {
	return policy.cliKeyScope === 'role' ? undefined : [...roles.deployer];
}

/** Seconds a CLI-login key lives, or `undefined` for no expiry (D485). */
export function cliKeyExpiresInSeconds(policy: Pick<OrgAuthPolicy, 'cliKeyTtlDays'>): number | undefined {
	return policy.cliKeyTtlDays > 0 ? policy.cliKeyTtlDays * 24 * 60 * 60 : undefined;
}

/**
 * Narrow an MCP client's scopes by the org's grant policy (D487). `read-only` keeps only
 * read-risk permissions; identity scopes (`openid`, `email`, …) pass through untouched.
 */
export function capMcpScopes<T extends string>(policy: Pick<OrgAuthPolicy, 'mcpGrants'>, scopes: Iterable<T>): T[] {
	const out: T[] = [];
	for (const scope of scopes) {
		if (policy.mcpGrants === 'read-only' && isPermission(scope) && permissionCatalog[scope].risk !== 'read')
			continue;
		out.push(scope);
	}
	return out;
}

/** Whether the org's policy refuses an MCP grant made at `grantedAt` (D487). */
export function mcpGrantRefused(
	policy: Pick<OrgAuthPolicy, 'mcpGrants' | 'mcpGrantsChangedAt'>,
	grantedAt: number | null,
): boolean {
	if (policy.mcpGrants !== 'block') return false;
	// Grants that predate the block keep working until someone revokes them in Connected apps.
	if (policy.mcpGrantsChangedAt !== null && grantedAt !== null && grantedAt < policy.mcpGrantsChangedAt)
		return false;
	return true;
}

/** Better Auth's per-key window for the daily limit (auth.ts uses the same 24 h). */
export const API_KEY_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Stamp the org's daily request limit onto API keys (D486). Better Auth snapshots the limit into
 * each `apikey` row at creation, so a key minted through a request (which may not set server-only
 * fields) and every existing key of the org are updated here. Keys record their org in
 * `metadata.orgId`, as plain or double-encoded JSON. Returns how many rows changed.
 */
export function applyApiKeyDailyLimit(
	sqlite: { run(sql: string, params: unknown[]): { changes: number } },
	target: { keyId: string } | { orgId: string },
	limit: number,
): number {
	try {
		if ('keyId' in target)
			return sqlite.run(
				'UPDATE apikey SET rateLimitEnabled = 1, rateLimitMax = ?, rateLimitTimeWindow = ? WHERE id = ?',
				[limit, API_KEY_RATE_WINDOW_MS, target.keyId],
			).changes;
		const plain = `"orgId":${JSON.stringify(target.orgId)}`;
		const encoded = `\\"orgId\\":\\"${target.orgId}\\"`;
		return sqlite.run(
			`UPDATE apikey SET rateLimitEnabled = 1, rateLimitMax = ?, rateLimitTimeWindow = ?
			 WHERE instr(coalesce(metadata, ''), ?) > 0 OR instr(coalesce(metadata, ''), ?) > 0`,
			[limit, API_KEY_RATE_WINDOW_MS, plain, encoded],
		).changes;
	} catch (error) {
		// Better Auth's tables are not migrated (unit tests, a half-set-up install).
		if (String(error).includes('no such table')) return 0;
		throw error;
	}
}

function rowToPolicy(row: AuthPolicyRow): OrgAuthPolicy {
	return {
		orgId: row.org_id,
		requireSso: row.require_sso === 1,
		require2fa: row.require_2fa === 1,
		allowedMethods: parseMethods(row.allowed_methods_json),
		sessionMaxAge: row.session_max_age ?? null,
		idleTimeout: row.idle_timeout ?? null,
		ipAllowlist: parseStringList(row.ip_allowlist_json),
		breakGlassUserIds: parseStringList(row.break_glass_user_ids_json),
		autoDisableUnusedServiceAccounts: row.auto_disable_unused_service_accounts === 1,
		cliKeyScope: row.cli_key_scope === 'role' ? 'role' : 'deployer',
		cliKeyTtlDays:
			typeof row.cli_key_ttl_days === 'number' ? row.cli_key_ttl_days : DEFAULT_CLI_KEY_TTL_DAYS,
		apiKeyDailyLimit:
			typeof row.api_key_daily_limit === 'number' && row.api_key_daily_limit > 0
				? row.api_key_daily_limit
				: DEFAULT_API_KEY_DAILY_LIMIT,
		mcpGrants:
			row.mcp_grants === 'read-only' || row.mcp_grants === 'block' ? row.mcp_grants : 'allow',
		mcpGrantsChangedAt: row.mcp_grants_changed_at ?? null,
	};
}

/** The org's policy, without a permission check. For hooks that run before a principal exists. */
export class AuthPolicyService {
	constructor(private readonly ctx: CoreContext) {}

	/**
	 * Internal read. A missing table (an install that has not run migration 0089 yet) is the
	 * defaults, never an exception: every request reads this path.
	 */
	forOrg(orgId: string): OrgAuthPolicy {
		try {
			const row = this.ctx.sqlite
				.query<AuthPolicyRow, [string]>('SELECT * FROM org_auth_policies WHERE org_id = ?')
				.get(orgId);
			return row ? rowToPolicy(row) : defaultAuthPolicy(orgId);
		} catch {
			return defaultAuthPolicy(orgId);
		}
	}

	get(principal: Principal): OrgAuthPolicy {
		this.ctx.iam.require(principal, 'sso:read', { type: 'org' });
		return this.forOrg(principal.orgId);
	}

	update(principal: Principal, input: OrgAuthPolicyInput): OrgAuthPolicy {
		this.ctx.iam.require(principal, 'sso:manage', { type: 'org' });
		const before = this.forOrg(principal.orgId);
		const policy = normalizeAuthPolicy(principal.orgId, input, before);
		// Stamp when the MCP grant policy changes: `block` refuses grants made after this (D487).
		if (policy.mcpGrants !== before.mcpGrants) policy.mcpGrantsChangedAt = this.ctx.now();
		this.#assertBreakGlassOwners(principal.orgId, policy.breakGlassUserIds);

		try {
			this.ctx.sqlite.run(
				`INSERT INTO org_auth_policies
				   (org_id, require_sso, require_2fa, allowed_methods_json, session_max_age,
				    idle_timeout, ip_allowlist_json, break_glass_user_ids_json,
				    auto_disable_unused_service_accounts, cli_key_scope, cli_key_ttl_days,
				    api_key_daily_limit, mcp_grants, mcp_grants_changed_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(org_id) DO UPDATE SET
				   require_sso = excluded.require_sso,
				   require_2fa = excluded.require_2fa,
				   allowed_methods_json = excluded.allowed_methods_json,
				   session_max_age = excluded.session_max_age,
				   idle_timeout = excluded.idle_timeout,
				   ip_allowlist_json = excluded.ip_allowlist_json,
				   break_glass_user_ids_json = excluded.break_glass_user_ids_json,
				   auto_disable_unused_service_accounts = excluded.auto_disable_unused_service_accounts,
				   cli_key_scope = excluded.cli_key_scope,
				   cli_key_ttl_days = excluded.cli_key_ttl_days,
				   api_key_daily_limit = excluded.api_key_daily_limit,
				   mcp_grants = excluded.mcp_grants,
				   mcp_grants_changed_at = excluded.mcp_grants_changed_at`,
				[
					policy.orgId,
					policy.requireSso ? 1 : 0,
					policy.require2fa ? 1 : 0,
					JSON.stringify(policy.allowedMethods),
					policy.sessionMaxAge,
					policy.idleTimeout,
					JSON.stringify(policy.ipAllowlist),
					JSON.stringify(policy.breakGlassUserIds),
					policy.autoDisableUnusedServiceAccounts ? 1 : 0,
					policy.cliKeyScope,
					policy.cliKeyTtlDays,
					policy.apiKeyDailyLimit,
					policy.mcpGrants,
					policy.mcpGrantsChangedAt,
				]
			);
		} catch (cause) {
			if (String(cause).includes('no such table') || String(cause).includes('no such column'))
				throw new ValidationError(
					'The org auth-policy table is missing a required column. Run the database migrations, then save again.'
				);
			throw cause;
		}

		if (policy.apiKeyDailyLimit !== before.apiKeyDailyLimit)
			applyApiKeyDailyLimit(this.ctx.sqlite, { orgId: policy.orgId }, policy.apiKeyDailyLimit);

		this.ctx.audit.record({
			principal,
			action: 'sso.auth_policy.update',
			resource: 'sso_auth_policy',
			resourceId: principal.orgId,
			args: {
				before,
				after: policy,
			},
			result: 'ok',
		});
		return policy;
	}

	/** Every break-glass id must still be an owner of this organisation. */
	#assertBreakGlassOwners(orgId: string, userIds: readonly string[]): void {
		if (userIds.length === 0) return;
		for (const userId of userIds) {
			const row = this.ctx.sqlite
				.query<{ role: string }, [string, string]>(
					'SELECT role FROM member WHERE organizationId = ? AND userId = ?'
				)
				.get(orgId, userId);
			if (!row || row.role !== 'owner')
				throw new ValidationError(
					'Every break-glass user must be an owner of this organisation.'
				);
		}
	}
}
