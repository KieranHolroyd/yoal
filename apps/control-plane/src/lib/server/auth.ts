import { betterAuth, type BetterAuthPlugin } from 'better-auth';
import { AUTH_RATE_LIMIT_RULES } from './auth-rate-limits';
import { isRoleReduction, revokeOrgSessions } from './member-sessions';
import { APIError, createAuthEndpoint, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { admin, jwt, magicLink, organization, twoFactor } from 'better-auth/plugins';
import { passkey } from '@better-auth/passkey';
import { apiKey } from '@better-auth/api-key';
import { sso as ssoPlugin } from '@better-auth/sso';
import { scim as scimPlugin } from '@better-auth/scim';
import { createAccessControl } from 'better-auth/plugins/access';
import { defaultStatements } from 'better-auth/plugins/organization/access';
import { sveltekitCookies } from 'better-auth/svelte-kit';
import { mcp } from '@better-auth/mcp';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { allPermissions, roles, statements, type Permission, type Role } from '@yoal/contracts';
import { applyApiKeyDailyLimit, preferredMembership } from '@yoal/core';
import { getRequestEvent } from '$app/server';
import * as z from 'zod';
import { allowDcr, authSecret, contentDomain, github, gitlab, mcpResource, openSignup, platformOrigin, smtp } from './config';
import { core } from './core';
import { MAGIC_LINK_TTL_SECONDS, sendInviteEmail, sendMagicLinkEmail, sendPasswordResetEmail } from './email';
import {
	PASSWORD_RESET_TTL_SECONDS,
	ResetThrottle,
	deleteResetTokens,
	discardResetToken,
	hashRequestIp,
	recordPasswordReset,
} from './password-reset';
import {
	enforceOwnerSecondFactor,
	markSessionSecondFactor,
	recordSecondFactorFailure,
	revokeSession,
	secondFactorAttemptsExhausted,
	userHasSecondFactor,
	userIsOwner,
} from './second-factor';
import { OAUTH_AUTHORIZE_PATH, authPathAllowedBeforeSecondFactor, factorProvedBy } from './second-factor-policy';
import { sqlite } from './db';
import { membershipRoleIn, preferredOrganizationId, rememberOrganization } from './org-membership';
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH, SetupAlreadyCompleteError, claimInstance, parseClaimInput } from './setup';
import { isValidSetupToken } from './setup-token';
import { signInEmailFromPath, signInMethodFromPath, signInRefusalForEmail, signInRefusalForUser } from './sso-enforcement';
import { provisionSsoUser } from './sso-provision';
import { clearStepUpForUser, markSessionStepUp, refreshStrongestStepUp, strongestStepUpClass } from './step-up';
import { stepUp } from './step-up/plugin';

/**
 * "Sign in with GitHub" credentials: `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET` from the
 * environment, else the OAuth client of Yoal's GitHub App (docs/GITHUB.md, D166). Read once at
 * boot, so an App created from the dashboard enables sign-in after the next restart.
 */
const githubOAuth = github ?? core.githubApp.oauthCredentials();
export const githubSignIn = Boolean(githubOAuth);
/** "Sign in with GitLab" from `GITLAB_CLIENT_ID`/`GITLAB_CLIENT_SECRET` (D178). */
export const gitlabSignIn = Boolean(gitlab);

/**
 * Better Auth: passwords, passkeys, GitHub and magic links (D103), invite-only, 2FA for owners
 * (D10); organizations with the
 * same RBAC statements the API/MCP/CLI use (D9); API keys and MCP OAuth 2.1 (D11).
 */
const ac = createAccessControl({
	...defaultStatements,
	...statements,
	// Both define `member`: keep Better Auth's actions (used by its endpoints) next to Yoal's.
	member: [...defaultStatements.member, ...statements.member],
});

/**
 * Yoal permissions → the Better Auth organization actions its endpoints check, so the same RBAC
 * table (DESIGN §6.2) governs invitations and membership changes. Better Auth itself stops
 * non-owners from inviting or promoting anyone to `owner`.
 */
const betterAuthEquivalents: Partial<Record<Permission, Record<string, string[]>>> = {
	'member:invite': { invitation: ['create', 'cancel'], member: ['create'] },
	'member:update-role': { member: ['update'] },
	'member:remove': { member: ['delete'] },
};

function statementsFor(role: Role): Record<string, string[]> {
	const grouped: Record<string, string[]> = { ac: ['read'] };
	const add = (resource: string, action: string) => {
		const list = (grouped[resource] ??= []);
		if (!list.includes(action)) list.push(action);
	};
	for (const permission of roles[role] as readonly Permission[]) {
		const [resource, action] = permission.split(':') as [string, string];
		add(resource, action);
		for (const [extra, actions] of Object.entries(betterAuthEquivalents[permission] ?? {}))
			for (const extraAction of actions) add(extra, extraAction);
	}
	if (role === 'owner') for (const action of ['update', 'delete']) add('organization', action);
	if (role === 'admin') add('organization', 'update');
	return grouped;
}

const organizationRoles = {
	owner: ac.newRole(statementsFor('owner')),
	admin: ac.newRole(statementsFor('admin')),
	deployer: ac.newRole(statementsFor('deployer')),
	viewer: ac.newRole(statementsFor('viewer')),
	// Guests are project-only (IAM.md §8.2): the member row exists so sign-in resolves an org, but
	// Better Auth's own endpoints grant them nothing. Yoal's project bindings are the only source.
	guest: ac.newRole({}),
};

/** Better Auth's API-key endpoints, gated by the same RBAC permissions as the dashboard (§6.2). */
const apiKeyEndpointPermissions: Record<string, Permission> = {
	'/api-key/create': 'apiKey:create',
	'/api-key/update': 'apiKey:create',
	'/api-key/delete': 'apiKey:revoke',
};

/**
 * True when the user's role in `orgId` (the active org, when given) grants `permission`. Without
 * an org this uses the preferred (last-used) membership, which only the bootstrap paths need.
 */
export function userHasOrgPermission(userId: string, permission: Permission, orgId?: string | null): boolean {
	const role = orgId ? membershipRoleIn(orgId, userId) : preferredMembership(sqlite, userId)?.role;
	return role ? (roles[role] as readonly Permission[]).includes(permission) : false;
}

/**
 * First-run setup (D102, setup.ts). Server-only: never on the HTTP router, so only the `/setup`
 * wizard's form action can call it, and it checks the setup token again itself. Creates the owner,
 * their organisation and membership atomically, then signs them in with an ordinary Better Auth
 * session. That session has proved no second factor, so the owner policy sends it straight to
 * enrolment, which the wizard walks through next.
 */
const claimSetupBody = z.object({
	token: z.string().optional(),
	name: z.string(),
	email: z.string(),
	organizationName: z.string(),
	password: z.string(),
});

const yoalSetup = {
	id: 'yoal-setup',
	endpoints: {
		claimSetup: createAuthEndpoint.serverOnly({ method: 'POST', body: claimSetupBody }, async (ctx) => {
			const body = ctx.body;
			if (!isValidSetupToken(body.token))
				throw new APIError('FORBIDDEN', { message: 'The setup link is not valid. Open the link the installer printed.' });
			const parsed = parseClaimInput(body);
			if (!parsed.ok) throw new APIError('BAD_REQUEST', { message: parsed.message });
			// Hash before the transaction: scrypt is async, the claim itself must not be.
			const { password, ...owner } = parsed.value;
			const passwordHash = await ctx.context.password.hash(password);
			let userId: string;
			try {
				({ userId } = claimInstance(sqlite, { ...owner, passwordHash }));
			} catch (error) {
				if (error instanceof SetupAlreadyCompleteError) throw new APIError('CONFLICT', { message: error.message });
				throw error;
			}
			const user = await ctx.context.internalAdapter.findUserById(userId);
			if (!user) throw new APIError('INTERNAL_SERVER_ERROR', { message: 'The owner account was not saved.' });
			const session = await ctx.context.internalAdapter.createSession(userId);
			if (!session) throw new APIError('INTERNAL_SERVER_ERROR', { message: 'Could not start a session.' });
			await setSessionCookie(ctx, { session, user });
			return ctx.json({ userId });
		}),
	},
} satisfies BetterAuthPlugin;

const API_KEY_RATE_WINDOW_MS = 24 * 60 * 60 * 1000;
const API_KEY_RATE_MAX = 100_000;

/**
 * Whether a database hook is running inside an SSO callback. SSO users are created by an
 * admin-configured provider on a domain the organisation proved; the ordinary invite-only rule
 * would reject that first sign-in. The path comes from the endpoint context Better Auth passes as
 * the second argument to database hooks.
 */
function isSsoCallbackPath(path: string | undefined): boolean {
	return Boolean(path && (path.startsWith('/sso/callback') || path.startsWith('/sso/saml2/sp/acs')));
}

/**
 * A SCIM provisioning request. The bearer token is verified by `core.scim.verify` before the
 * plugin runs; directory-driven user creation is the one other exception to invite-only sign-up
 * (an administrator minted the token, so the IdP is trusted exactly like an SSO provider).
 */
function isScimPath(path: string | undefined): boolean {
	return Boolean(path && path.includes('/scim/v2'));
}

const secure = platformOrigin.startsWith('https://');
const platformHost = new URL(platformOrigin).hostname;

/** At most one reset email a minute and five an hour per address (on top of Better Auth's per-IP limit). */
const resetThrottle = new ResetThrottle({ perMinute: 1, perHour: 5 });

/**
 * Better Auth calls this only for an address that has an account, and waits for it before
 * answering. So it returns at once and sends in the background: the response takes as long
 * either way and never says whether the address exists. A link that is not sent (no SMTP, or the
 * address is throttled) is deleted rather than left valid.
 */
async function sendResetPassword({ user, url, token }: { user: { id: string; email: string }; url: string; token: string }) {
	void (async () => {
		if (!smtp) {
			discardResetToken(sqlite, token);
			console.info(`[auth] password reset requested for user ${user.id}, but email is not set up: an operator can run scripts/reset-password.ts`);
			return;
		}
		if (!resetThrottle.take(user.email)) {
			discardResetToken(sqlite, token);
			console.info(`[auth] password reset for user ${user.id} throttled (1 a minute, 5 an hour per address)`);
			return;
		}
		await sendPasswordResetEmail(user.email, url, PASSWORD_RESET_TTL_SECONDS);
	})().catch((error) => console.error('[auth] could not send a password reset email:', error));
}

export const auth = betterAuth({
	baseURL: platformOrigin,
	secret: authSecret,
	database: sqlite,
	// Passwords work everywhere, including plain-HTTP or IP-only installs where passkeys can't (D103).
	// Public password sign-up stays off outside open-signup dev servers: an invitee could otherwise
	// be beaten to their invitation by anyone who knows their address. Passwords are set by the setup
	// wizard or from Settings → Profile & sign-in by a signed-in user.
	emailAndPassword: {
		enabled: true,
		disableSignUp: !openSignup,
		minPasswordLength: MIN_PASSWORD_LENGTH,
		maxPasswordLength: MAX_PASSWORD_LENGTH,
		// Forgot password (password-reset.ts): a 30-minute, single-use link by email. Using it signs
		// out every session and never signs in, so owners still prove a second factor afterwards.
		sendResetPassword,
		resetPasswordTokenExpiresIn: PASSWORD_RESET_TTL_SECONDS,
		revokeSessionsOnPasswordReset: true,
		onPasswordReset: async ({ user }, request) => {
			// One link resets once; any other links sent before it stop working too.
			deleteResetTokens(sqlite, user.id);
			// A password reset is a clearing event for step-up (STEP-UP.md §3): the person who reset
			// is not the person who was at the keyboard a minute ago.
			clearStepUpForUser(user.id);
			try {
				recordPasswordReset(core.audit, sqlite, { userId: user.id, method: 'email', ipHash: hashRequestIp(request) });
			} catch (error) {
				console.error('[auth] could not audit a password reset:', error);
			}
		},
	},
	// Per IP, in production (Better Auth's default limiter). Password reset, password sign-in, magic
	// links, two-factor and passkey verification each have an explicit rule (auth-rate-limits.ts,
	// D483); hooks.server.ts logs when one trips.
	rateLimit: {
		customRules: { ...AUTH_RATE_LIMIT_RULES },
	},
	// SSO providers are managed only by Settings → People & access → Single sign-on (sso_providers → syncSsoProviders). The
	// plugin's own register/update/delete and domain-verification endpoints are closed, so a
	// signed-in user cannot register an IdP of their own or edit the synced rows.
	disabledPaths: [
		// Yoal owns the org lifecycle (docs/ORGANISATIONS.md O1): Better Auth's own delete removes the
		// org row and orphans every Yoal row keyed by it, and create/update/leave skip Yoal's policy,
		// slug rules and audit. The router refuses these; Yoal's routes call the server API.
		'/organization/create',
		'/organization/update',
		'/organization/delete',
		'/organization/leave',
		'/sso/register',
		'/sso/update-provider',
		'/sso/delete-provider',
		'/sso/providers',
		'/sso/get-provider',
		'/sso/request-domain-verification',
		'/sso/verify-domain',
	],
	socialProviders: {
		...(githubOAuth ? { github: { clientId: githubOAuth.clientId, clientSecret: githubOAuth.clientSecret } } : {}),
		...(gitlab ? { gitlab } : {})
	},
	trustedOrigins: [platformOrigin],
	user: {
		additionalFields: {
			/**
			 * The org the caller last used. Server-written only; a new session starts here
			 * (falling back to the first membership), which is IAM.md I5's "last used org".
			 */
			lastOrganizationId: { type: 'string', required: false, input: false },
		},
	},
	session: {
		additionalFields: {
			// The second factor this session proved ('passkey' | 'totp' | 'backup-code'), set by the
			// after-hook below. Owners need it before using the platform (second-factor-policy.ts).
			secondFactor: { type: 'string', required: false, input: false },
			// How the session was established, for the org auth policy's allowed-methods check
			// (IAM.md I21). Set from the Better Auth endpoint path when the session is created.
			signInMethod: { type: 'string', required: false, input: false },
			// Last request seen, at most once a minute (hooks.server.ts). The idle-timeout clock.
			lastSeenAt: { type: 'number', required: false, input: false },
			// Step-up verification window (STEP-UP.md §3). Server-written only: `input: false` means a
			// client cannot claim it verified. `strongest` is the strongest factor the person has
			// enrolled now, so adding a passkey can never leave an old basic verification sufficient.
			verificationAt: { type: 'number', required: false, input: false },
			verificationClass: { type: 'string', required: false, input: false },
			strongest: { type: 'string', required: false, input: false },
		},
	},
	databaseHooks: {
		session: {
			create: {
				// Better Auth only records `activeOrganizationId` when a user is created or accepts an
				// invitation, so every other sign-in starts without an org. Pick the active org at
				// session creation (IAM.md I5, §8.1); the organization plugin owns the column.
				before: async (session, context) => {
					const organizationId = preferredOrganizationId(session.userId);
					const method = signInMethodFromPath((context as { path?: string } | undefined)?.path);
					// The org auth policy is enforced before the session exists, so a password or
					// GitHub sign-in on an SSO-required org never reaches an authenticated request.
					if (method) {
						const refusal = signInRefusalForUser(session.userId, method);
						if (refusal) throw new APIError('FORBIDDEN', { message: refusal, code: 'SIGN_IN_POLICY' });
					}
					return {
						data: {
							...session,
							...(organizationId ? { activeOrganizationId: organizationId } : {}),
							...(method ? { signInMethod: method } : {}),
							lastSeenAt: Date.now(),
							// A fresh sign-in seeds the step-up window (STEP-UP.md §3). Only a passkey
							// sign-in is strong at this point; a TOTP/backup-code challenge creates a new
							// session and the after-hook below upgrades it.
							verificationAt: Date.now(),
							verificationClass: method === 'passkey' ? 'strong' : 'basic',
							strongest: strongestStepUpClass(session.userId),
						},
					};
				},
			},
			update: {
				// Keep the remembered org in step with switches (including invitation acceptance, which
				// Better Auth performs itself by updating the session's activeOrganizationId).
				after: async (session) => {
					const organizationId = (session as { activeOrganizationId?: string | null }).activeOrganizationId;
					if (organizationId && session.userId) rememberOrganization(session.userId, organizationId);
				},
			},
		},
		user: {
			create: {
				// Invite-only (D10). The owner is created by the setup wizard (D102, `claimSetup`
				// above), never by whoever signs up first: until setup is done, sign-up is refused.
				// Invitations are Better Auth organization invitations by email. An SSO callback is the
				// one exception: the provider is admin-configured and its domain is verified by Yoal,
				// so the IdP has already proved the address (IAM.md I19, §8.3).
				before: async (user, context) => {
					const count = sqlite.query<{ count: number }, []>('SELECT count(*) AS count FROM user').get();
					if ((count?.count ?? 0) === 0) {
						if (!openSignup)
							throw new APIError('FORBIDDEN', {
								message: 'Yoal is not set up yet. Open the setup link the installer printed.',
							});
						// Dev/open-signup installs: the first user is the platform admin (DESIGN §6.2).
						return { data: { ...user, role: 'admin' } };
					}
					if (openSignup) return;
					if (
						isSsoCallbackPath((context as { path?: string } | undefined)?.path) ||
						isScimPath((context as { path?: string } | undefined)?.path)
					)
						return;
					const invited = sqlite
						.query<{ id: string }, [string, string]>(
							"SELECT id FROM invitation WHERE lower(email) = ? AND status = 'pending' AND expiresAt > ?",
						)
						// Better Auth stores dates as ISO-8601 text; comparing against a number would always
						// pass in SQLite (text sorts after numbers), letting expired invitations sign up.
						.get(user.email.toLowerCase(), new Date().toISOString());
					if (!invited)
						throw new APIError('FORBIDDEN', {
							message: 'Yoal is invite-only. Ask an owner to invite your email address.',
						});
				},
			},
		},
	},
	hooks: {
		before: createAuthMiddleware(async (ctx) => {
			// Trusted in-process calls without request headers (e.g. the CLI token exchange) do their
			// own checks; anything carrying a user session is held to that user's role and factor.
			if (!ctx.request && !ctx.headers) return;

			// Email-first sign-in policy (IAM.md I19/I21): refuse password and magic-link attempts for
			// an address an org requires SSO for, before a session or user row exists.
			const emailSignIn = signInEmailFromPath(ctx.path, ctx.body);
			if (emailSignIn) {
				const refusal = signInRefusalForEmail(emailSignIn.email, emailSignIn.method);
				if (refusal) throw new APIError('FORBIDDEN', { message: refusal, code: 'SIGN_IN_POLICY' });
			}

			const session = await getSessionFromCtx(ctx);
			if (!session) return; // the endpoint itself rejects unauthenticated calls

			// Second factor: owners (D10) and, when the org policy says so, every member (IAM.md I21).
			// An unproven session may only sign in, verify a factor, or (with no factor yet) enrol one.
			const sessionFactor = (session.session as { secondFactor?: string | null }).secondFactor;
			const policy = session.session.activeOrganizationId
				? core.authPolicy.forOrg(session.session.activeOrganizationId)
				: null;
			// A proven session never needs the owner/policy lookup (the check below is `!sessionFactor` too).
			const requiresSecondFactor =
				!sessionFactor &&
				((enforceOwnerSecondFactor && userIsOwner(session.user.id, session.session.activeOrganizationId)) ||
					Boolean(policy?.require2fa));
			if (requiresSecondFactor) {
				if (secondFactorAttemptsExhausted(session.session.id)) {
					revokeSession(session.session.id);
					throw new APIError('TOO_MANY_REQUESTS', {
						message: 'Too many incorrect codes. Sign in again to retry.',
					});
				}
				// An MCP client's authorization request resumes after the challenge rather than failing.
				if (ctx.path === OAUTH_AUTHORIZE_PATH && ctx.request?.method === 'GET') {
					const url = new URL(ctx.request.url);
					throw ctx.redirect(`/two-factor?redirect=${encodeURIComponent(`${url.pathname}${url.search}`)}`);
				}
				if (!authPathAllowedBeforeSecondFactor(ctx.path, userHasSecondFactor(session.user.id)))
					throw new APIError('FORBIDDEN', {
						message: 'Verify your second factor (passkey or authenticator app) first.',
						code: 'SECOND_FACTOR_REQUIRED',
					});
			}

			const permission = apiKeyEndpointPermissions[ctx.path];
			if (permission && !userHasOrgPermission(session.user.id, permission, session.session.activeOrganizationId))
				throw new APIError('FORBIDDEN', { message: `Your role does not include ${permission}.` });
		}),
		after: createAuthMiddleware(async (ctx) => {
			// Reconcile what the SCIM plugin just wrote: members with the default role, immediate
			// deprovisioning, and the `iam_groups` mirror. Idempotent, so a GET is harmless.
			if (isScimPath(ctx.path)) {
				try {
					core.scim.syncFromScim();
				} catch (error) {
					console.error('[scim] could not reconcile directory state:', error);
				}
			}

			// Keys minted through Better Auth's own endpoint get the org's daily limit too (D486), the
			// same as the dashboard action, which can no longer be the only route to a limited key.
			if (ctx.path === '/api-key/create' && !(ctx.context.returned instanceof APIError)) {
				const keyId = (ctx.context.returned as { id?: unknown } | undefined)?.id;
				const orgId = (await getSessionFromCtx(ctx).catch(() => null))?.session.activeOrganizationId;
				if (typeof keyId === 'string' && orgId)
					applyApiKeyDailyLimit(sqlite, { keyId }, core.authPolicy.forOrg(orgId).apiKeyDailyLimit);
			}

			const factor = factorProvedBy(ctx.path);
			if (!factor) return;
			if (ctx.context.returned instanceof APIError) {
				// Better Auth limits attempts during password sign-in, but not when a signed-in session
				// verifies a code. Cap guesses from an unproven session; passkey failures prove
				// nothing either way.
				if (factor === 'passkey') return;
				const session = await getSessionFromCtx(ctx).catch(() => null);
				const proven = (session?.session as { secondFactor?: string | null } | undefined)?.secondFactor;
				const policy = session?.session.activeOrganizationId
					? core.authPolicy.forOrg(session.session.activeOrganizationId)
					: null;
				if (!session || proven) return;
				const requiresSecondFactor =
					(enforceOwnerSecondFactor && userIsOwner(session.user.id, session.session.activeOrganizationId)) ||
					Boolean(policy?.require2fa);
				if (!requiresSecondFactor) return;
				if (recordSecondFactorFailure(session.session.id)) revokeSession(session.session.id);
				return;
			}
			// Sign-in and first-time TOTP verification create a new session; otherwise it's this one.
			const sessionId =
				ctx.context.newSession?.session.id ?? (await getSessionFromCtx(ctx).catch(() => null))?.session.id;
			if (sessionId) {
				markSessionSecondFactor(sessionId, factor);
				// A passkey, TOTP code or backup code is a strong factor. This is also how enrolling
				// one satisfies step-up immediately (STEP-UP.md §3) and how a first-time enrolment
				// upgrades this session's class.
				const user = ctx.context.newSession?.user ?? (await getSessionFromCtx(ctx).catch(() => null))?.user;
				if (user?.id) {
					markSessionStepUp(sessionId, user.id, 'strong');
					refreshStrongestStepUp(user.id);
				}
			}
		}),
	},
	advanced: {
		// `__Host-` cookies only (DESIGN §5, D19): no Domain attribute, Secure, Path=/.
		cookiePrefix: secure ? '__Host-yoal' : 'yoal',
		useSecureCookies: secure,
	},
	plugins: [
		// SSO (IAM.md I19, §8.3). `@better-auth/sso` 1.7.15. Yoal owns provider storage
		// (`sso_providers`, 0087), domain ownership (`sso_domains`, the `yoal-verify=` TXT check) and
		// JIT membership, so organisation provisioning and the plugin's domain verification are off.
		// `syncSsoProviders()` copies each enabled row into the plugin's `ssoProvider` table at boot
		// and after every settings change. The callback is the plugin default,
		// `/api/auth/sso/callback/:providerId`, which Settings → People & access → Single sign-on shows for the IdP registration.
		// `providersLimit: 0` plus `disabledPaths` above means only this sync writes providers.
		ssoPlugin({
			organizationProvisioning: { disabled: true },
			domainVerification: { enabled: false },
			providersLimit: 0,
			// Group claims can change between sign-ins (someone joins or leaves a team at the IdP),
			// so JIT provisioning runs every time and replaces only `source = 'sso'` membership.
			provisionUserOnEveryLogin: true,
			// SAML Single Logout (IAM.md I19, §8.3). The plugin then serves
			// `/api/auth/sso/saml2/sp/slo/:providerId`: an IdP-initiated LogoutRequest deletes the
			// matching platform session (and the cookie if it is the current one) before answering
			// with a LogoutResponse. The SP metadata advertises that URL with both bindings, and
			// `/sso/logout` keeps its existing local-sign-out redirect for SP-initiated flows.
			saml: { enableSingleLogout: true },
			provisionUser: async ({ user, provider, userInfo }) => {
				provisionSsoUser({ user, provider, userInfo });
			},
		}),
		// SCIM 2.0 provisioning (IAM.md I20, §8.4). The plugin serves `/api/auth/scim/v2` and owns
		// its resource tables. Yoal supplies the per-organisation bearer credential and the
		// behavioural layer: users become members, deactivation revokes everything, and groups
		// mirror into `iam_groups` (`core.scim`, called from the after-hook below).
		scimPlugin({
			connections: [],
			authentication: {
				verifyBearerToken: async ({ token }) => {
					const verified = core.scim.verify(token);
					if (!verified) return null;
					return {
						connection: {
							id: verified.orgId,
							provisioningDomainId: verified.orgId,
						},
						credentialId: verified.tokenId,
						scopes: [
							'scim.users.read',
							'scim.users.write',
							'scim.groups.read',
							'scim.groups.write',
						] as const,
					};
				},
			},
			compatibility: { microsoftEntra: { acceptLegacyGroupSchema: true } },
		}),
		// Stable signing key for access/ID tokens + /jwks (required by mcp()).
		jwt(),
		// mcp() *is* the OAuth 2.1 provider — never also register oauthProvider().
		mcp({
			resource: mcpResource,
			loginPage: '/login',
			consentPage: '/consent',
			scopes: ['openid', 'profile', 'email', 'offline_access', ...allPermissions],
			allowDynamicClientRegistration: allowDcr,
			allowUnauthenticatedClientRegistration: allowDcr,
			clientRegistrationDefaultApplicationType: 'infer',
		}),
		cimd({ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' }),
		organization({
			ac,
			roles: organizationRoles,
			creatorRole: 'owner',
			// A project guest invitation records the project and role it is for (IAM.md §8.2).
			// Better Auth adds the columns at boot; acceptance turns them into a project binding.
			schema: {
				invitation: {
					additionalFields: {
						projectId: { type: 'string', required: false, input: true },
						projectRole: { type: 'string', required: false, input: true },
					},
				},
			},
			// Orgs come from bootstrap (or open signup) and invitations, never self-service (D10).
			allowUserToCreateOrganization: false,
			organizationLimit: 10,
			membershipLimit: 100,
			sendInvitationEmail: async ({ id, email, organization }) => {
				await sendInviteEmail(
					email,
					organization.name,
					`${platformOrigin}/accept-invitation/${id}`,
				);
			},
			organizationHooks: {
				// Accepting an invitation makes that org active (Better Auth sets the session field);
				// remember it so the next sign-in starts there too (IAM.md I5, §8.1).
				afterAcceptInvitation: async ({ organization, user, invitation }) => {
					rememberOrganization(user.id, organization.id);
					// A project invitation becomes a project-scope binding, and only that (IAM.md §8.2):
					// the new member is a `guest` and `ensureMemberBindingFor` never gives it org access.
					const projectId = invitation.projectId;
					if (typeof projectId !== 'string' || !projectId) return;
					try {
						core.ctx.iam.grantGuestProject({
							orgId: organization.id,
							userId: user.id,
							projectId,
							roleId: invitation.projectRole === 'deployer' ? 'deployer' : 'viewer',
							createdBy: invitation.inviterId,
						});
					} catch (error) {
						console.error('[auth] could not grant the invited project access:', error);
					}
				},
				// Removing a member revokes their bindings too, including a guest's project access, and
				// ends their sessions working in this org (D484).
				afterRemoveMember: async ({ organization, user }) => {
					try {
						core.ctx.iam.removeUserBindings(organization.id, user.id);
					} catch (error) {
						console.error('[auth] could not remove the member’s bindings:', error);
					}
					try {
						const ended = revokeOrgSessions(sqlite, user.id, organization.id);
						if (ended) console.info(`[auth] ended ${ended} session(s) of a removed member in org ${organization.id}`);
					} catch (error) {
						console.error('[auth] could not end the removed member’s sessions:', error);
					}
				},
				// A reduced role ends the member's sessions in this org (D484); any role change clears
				// their step-up window (STEP-UP.md §3).
				afterUpdateMemberRole: async ({ organization, user, previousRole, member }) => {
					// The engine authorises from iam bindings, not `member.role`: re-mirror the built-in
					// binding for any path that changes the role (the dashboard action also syncs; this
					// covers a direct POST to /api/auth/organization/update-member-role).
					try {
						core.ctx.iam.syncMemberRole(organization.id, user.id);
					} catch (error) {
						console.error('[auth] could not re-mirror the member role binding:', error);
					}
					try {
						clearStepUpForUser(user.id);
						if (isRoleReduction(previousRole, member.role)) {
							const ended = revokeOrgSessions(sqlite, user.id, organization.id);
							if (ended) console.info(`[auth] ended ${ended} session(s) after a role reduction in org ${organization.id}`);
						}
					} catch (error) {
						console.error('[auth] could not end sessions after a role change:', error);
					}
				},
			},
		}),
		admin(),
		passkey({ rpID: platformHost, rpName: 'Yoal', origin: platformOrigin }),
		// Accounts without a password (passkey/GitHub/magic link) enrol TOTP without one; accounts with
		// a password must re-enter it to add or remove the app (Better Auth's rule, D103).
		twoFactor({ issuer: 'Yoal', allowPasswordless: true }),
		apiKey({
			defaultPrefix: 'yoal_',
			enableMetadata: true,
			// The plugin default (10 per 24h) locks out the CLI after a handful of deploys.
			rateLimit: { enabled: true, timeWindow: API_KEY_RATE_WINDOW_MS, maxRequests: API_KEY_RATE_MAX },
		}),
		magicLink({
			expiresIn: MAGIC_LINK_TTL_SECONDS,
			sendMagicLink: async ({ email, url }) => {
				await sendMagicLinkEmail(email, url);
			},
		}),
		// Step-up verification (STEP-UP.md §5): the endpoints under /api/auth/step-up. Enforcement
		// itself lives in `@yoal/contracts`' `requireStepUp` and is gated by `YOAL_STEP_UP`.
		stepUp(),
		yoalSetup,
		// Must stay last: it copies Set-Cookie from server-side calls onto the SvelteKit response.
		sveltekitCookies(getRequestEvent),
	],
});

/**
 * Keys snapshot their rate limit into their own row at creation, so raising the plugin default
 * doesn't reach existing keys. Lift any key still on the old plugin default (10 per 24h).
 */
export function backfillApiKeyRateLimits(): number {
	const result = sqlite
		.query('UPDATE apikey SET rateLimitMax = ?, rateLimitTimeWindow = ? WHERE rateLimitMax = 10 AND rateLimitTimeWindow = ?')
		.run(API_KEY_RATE_MAX, API_KEY_RATE_WINDOW_MS, API_KEY_RATE_WINDOW_MS);
	return result.changes;
}

/**
 * Installs that predate the platform-admin role have no `admin` user. Promote the earliest user
 * (the bootstrap owner) so fleet management keeps working after the upgrade.
 */
export function ensurePlatformAdmin(): string | undefined {
	const hasAdmin = sqlite
		.query<{ id: string }, []>("SELECT id FROM user WHERE ',' || replace(coalesce(role, ''), ' ', '') || ',' LIKE '%,admin,%' LIMIT 1")
		.get();
	if (hasAdmin) return undefined;
	const first = sqlite.query<{ id: string }, []>('SELECT id FROM user ORDER BY createdAt ASC LIMIT 1').get();
	if (!first) return undefined;
	sqlite.run("UPDATE user SET role = 'admin' WHERE id = ?", [first.id]);
	return first.id;
}

export type Session = typeof auth.$Infer.Session;
export { contentDomain };
