/**
 * Explicit per-IP limits for Better Auth's sign-in endpoints (D483), plus a log line when one trips.
 *
 * Better Auth's limiter runs in production only and has a generic default (100 per 10 s, and 3 per
 * 10 s for `/sign-in/*`). Spelling the sensitive endpoints out keeps their limits stable across
 * Better Auth upgrades and makes them reviewable in one place. Windows are seconds. These stack with
 * the per-address reset throttle in `auth.ts` and the session failure budgets for second factors
 * (`second-factor.ts`) and step-up (STEP-UP.md §5).
 */
export const AUTH_RATE_LIMIT_RULES = {
	// Password reset (unchanged): request links 3 a minute; using a token a handful a minute.
	'/request-password-reset': { window: 60, max: 3 },
	'/reset-password': { window: 60, max: 5 },
	'/reset-password/*': { window: 60, max: 10 },
	// Password sign-in: 5 a minute per IP is plenty for a person and slows guessing.
	'/sign-in/email': { window: 60, max: 5 },
	// Requesting a magic link sends mail: 3 a minute, like a reset link.
	'/sign-in/magic-link': { window: 60, max: 3 },
	// Following a magic link: tokens are long and random, so a few more.
	'/magic-link/verify': { window: 60, max: 10 },
	// Second factor at sign-in: 6-digit codes are guessable, so keep this tight.
	'/two-factor/verify-totp': { window: 60, max: 5 },
	'/two-factor/verify-backup-code': { window: 60, max: 5 },
	'/two-factor/verify-otp': { window: 60, max: 5 },
	// Passkey sign-in can't be guessed, but each attempt costs a signature check.
	'/passkey/verify-authentication': { window: 60, max: 10 },
} as const satisfies Record<string, { window: number; max: number }>;

const AUTH_PREFIX = '/api/auth';

/** The rule a request path falls under, or null. Mirrors Better Auth's exact-or-`/*` matching. */
export function authRateLimitRuleFor(pathname: string): keyof typeof AUTH_RATE_LIMIT_RULES | null {
	if (!pathname.startsWith(`${AUTH_PREFIX}/`)) return null;
	const path = pathname.slice(AUTH_PREFIX.length).replace(/\/+$/, '');
	for (const rule of Object.keys(AUTH_RATE_LIMIT_RULES) as (keyof typeof AUTH_RATE_LIMIT_RULES)[]) {
		if (rule.endsWith('/*') ? path.startsWith(rule.slice(0, -1)) : path === rule) return rule;
	}
	return null;
}

/** One log line per rule and client per minute, so an attack does not flood the journal. */
const LOG_EVERY_MS = 60_000;
const lastLogged = new Map<string, number>();

/**
 * Log a tripped auth limit (D483). Called with every `/api/auth/*` response; it does nothing unless
 * the response is a 429 on one of the rules above. `client` should already be hashed. Returns
 * whether a line was written, for tests.
 */
export function noteAuthRateLimit(
	pathname: string,
	status: number,
	client: string,
	now: number = Date.now(),
	log: (line: string) => void = (line) => console.warn(line)
): boolean {
	if (status !== 429) return false;
	const rule = authRateLimitRuleFor(pathname);
	if (!rule) return false;
	const key = `${rule}|${client}`;
	const previous = lastLogged.get(key);
	if (previous !== undefined && now - previous < LOG_EVERY_MS) return false;
	lastLogged.set(key, now);
	if (lastLogged.size > 10_000) {
		for (const [entry, at] of lastLogged) if (now - at >= LOG_EVERY_MS) lastLogged.delete(entry);
	}
	const { window, max } = AUTH_RATE_LIMIT_RULES[rule];
	log(`[auth] rate limit tripped on ${rule} (${max} per ${window}s) for client ${client}`);
	return true;
}
