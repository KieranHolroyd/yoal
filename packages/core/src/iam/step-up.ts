import { STEP_UP_WINDOW_MS, StepUpRequiredError, type Permission, type PlatformPermission, type Principal } from '@yoal/contracts';

/**
 * Step-up enforcement wiring (STEP-UP.md §8, D481).
 *
 * The rules themselves live in `@yoal/contracts` (`requireStepUp`, `StepUpRequiredError`); this
 * module only decides whether they are switched on. Enforcement is **on by default** now that the
 * verification plugin and the VerifyDialog ship (passkey, authenticator code, backup code, password
 * and email code). `YOAL_STEP_UP=0` turns it off. When the variable is unset it is also off in dev
 * password-login mode (`YOAL_DEV_PASSWORD_LOGIN=1`, never available in production) and under
 * `bun test` (`NODE_ENV=test`), the same carve-out `YOAL_OWNER_2FA` has, so headless e2e suites and
 * unit tests sign in and act without a dialog. `YOAL_STEP_UP=1` forces it on everywhere.
 *
 * Read the variables per check rather than caching them at module load, so a test (or a runtime
 * toggle) sees the current value and there is one source of truth for every surface.
 */
export function stepUpEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const flag = env.YOAL_STEP_UP?.trim();
	if (flag === '1') return true;
	if (flag === '0') return false;
	if (env.YOAL_DEV_PASSWORD_LOGIN === '1') return false;
	if (env.NODE_ENV === 'test') return false;
	return true;
}

/**
 * Whether a principal can be asked to verify at the keyboard. Only a person's `user` principal is
 * session-backed; API keys, MCP clients, service accounts and jobs cannot show a dialog, so they
 * follow the catalog's token rule instead (STEP-UP.md §7).
 */
export function stepUpAppliesTo(principal: { kind: string }): boolean {
	return principal.kind === 'user';
}

/**
 * Step-up for a platform action (D450, STEP-UP.md §4 "Platform admin: … self-update"). Platform
 * permissions are not in the org catalog, so `requireStepUp` cannot name them; this applies the
 * same window rule and throws the same `StepUpRequiredError` (its `permission` is the platform
 * permission's name), so the dashboard's VerifyDialog opens and retries. It follows `stepUpEnabled`,
 * like every other step-up check; machine principals are refused by the caller's session rule.
 */
export function requirePlatformStepUp(
	principal: Principal,
	permission: PlatformPermission,
	now: number = Date.now(),
	env: Record<string, string | undefined> = process.env,
): void {
	if (!stepUpEnabled(env) || !stepUpAppliesTo(principal)) return;
	const verification = principal.verification;
	const stale =
		!verification ||
		now - verification.at >= STEP_UP_WINDOW_MS ||
		(verification.strongest === 'strong' && verification.class !== 'strong');
	if (stale) throw new StepUpRequiredError(permission as unknown as Permission, 'window');
}

/**
 * Whether the catalog's token rule refuses this credential (STEP-UP.md §7, D481). An API key or an
 * MCP token is a person's credential that cannot show a dialog. When step-up is on, a permission
 * whose token rule is `deny` or `session-only` (account security, minting access, members, live
 * shells, IAM administration) may only be used from a dashboard session, because holding a token
 * never proves the person is at the keyboard now. `allow` permissions (credential reveals,
 * destructive deletes) keep working with a scoped token.
 * MCP's confirmed writes (`mcpConfirmedWrites`) stay usable: the human confirmation is their gate.
 */
export function tokenRuleRefuses(
	principal: { kind: string },
	meta: { tokens: string },
	confirmedOverMcp: boolean,
): boolean {
	if (principal.kind !== 'apiKey' && principal.kind !== 'mcp') return false;
	if (meta.tokens === 'allow') return false;
	if (principal.kind === 'mcp' && confirmedOverMcp) return false;
	return true;
}
