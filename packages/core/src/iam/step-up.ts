import { STEP_UP_WINDOW_MS, StepUpRequiredError, type Permission, type PlatformPermission, type Principal } from '@yoal/contracts';

/**
 * Step-up enforcement wiring (STEP-UP.md §8).
 *
 * The rules themselves live in `@yoal/contracts` (`requireStepUp`, `StepUpRequiredError`); this
 * module only decides whether they are switched on. It is off unless `YOAL_STEP_UP=1`, because
 * until the verification plugin and `VerifyDialog` ship (STEP-UP.md §10, steps 2–3) a challenged
 * user has no way to verify. Defaulting off also keeps headless e2e and `bun test` unchanged.
 *
 * Read the variable per check rather than caching it at module load, so a test (or a runtime
 * toggle) sees the current value and there is one source of truth for every surface.
 */
export function stepUpEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return env.YOAL_STEP_UP === '1';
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
 * permission's name), so the dashboard's VerifyDialog opens and retries. Off unless `YOAL_STEP_UP=1`,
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
