import type { RequestEvent } from '@sveltejs/kit';
import type { AuthInfo } from '@modelcontextprotocol/server';
import { buildPrincipal, capMcpScopes, isPlatformAdminUser, mcpGrantOrg, mcpGrantRefused, mcpKeyPrincipal, membershipIn, resolveMembership } from '@yoal/core';
import type { AccessKeyVerification, Membership, YoalTokenAudiences } from '@yoal/core';
import { serviceAccountPrincipalFromYoalToken, verifyYoalToken } from '@yoal/core';
import type { Permission, Principal, Restriction, Role } from '@yoal/contracts';
import {
	WORKLOAD_IDENTITY_AUDIENCE,
	effectivePermissions,
	isPermission,
	roles as roleDefinitions,
} from '@yoal/contracts';
import { auth } from './auth';
import { openSignup } from './config';
import { core } from './core';
import { sqlite } from './db';
import { membershipRoleIn } from './org-membership';
import { verificationFromSession } from './step-up';

/** The request's client address, before it is hashed for audit or storage. */
function clientIp(request: Request): string | undefined {
	return (
		request.headers.get('cf-connecting-ip') ??
		request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
		request.headers.get('x-real-ip') ??
		undefined
	);
}

function hashIp(request: Request): string | undefined {
	const ip = clientIp(request);
	if (!ip) return undefined;
	// Never store a raw IP; a salted truncated hash is enough for abuse correlation.
	return new Bun.CryptoHasher('sha256').update(`ip:${ip}`).digest('hex').slice(0, 16);
}

/**
 * Resolve a dashboard/browser session into the shared Principal shape. Returns `undefined` for a
 * signed-in user who belongs to no org yet (an invitee who hasn't accepted): they can reach
 * `/accept-invitation/*` but no org-scoped surface.
 *
 * The org is the credential's, then the session's `activeOrganizationId` when it is a membership,
 * then the preferred (last-used) membership (IAM.md I5, docs/ORGANISATIONS.md §4).
 * `resolveMembership` remains the fallback because the setup wizard and open-signup bootstrap
 * create the user's org on first use.
 */
export function principalFromSession(
	userId: string,
	request: Request,
	options: {
		name?: string;
		granted?: Iterable<string>;
		kind?: Principal['kind'];
		/** `session.activeOrganizationId`: the org the caller last switched to. */
		activeOrganizationId?: string | null;
		/** A credential's bound org (an API key's `org_id`); it wins and never falls back. */
		orgId?: string;
		/** The Better Auth session row; its optional step-up fields become `Principal.verification`. */
		session?: unknown;
	} = {},
): Principal | undefined {
	const membership = membershipFrom(userId, options);
	if (!membership) return undefined;
	const principal = buildPrincipal({
		userId,
		orgId: membership.orgId,
		role: membership.role,
		kind: options.kind ?? 'user',
		granted: options.granted,
		ipHash: hashIp(request),
		platformAdmin: isPlatformAdminUser(sqlite, userId),
	});
	// STEP-UP.md §6: only a session row can carry a verification window. A key or MCP principal
	// cannot show a dialog, so it stays undefined and the catalog's token rule decides (§7).
	if (options.kind === undefined || options.kind === 'user') {
		const verification = verificationFromSession(options.session);
		if (verification) principal.verification = verification;
	}
	return principal;
}

function membershipFrom(
	userId: string,
	options: { name?: string; activeOrganizationId?: string | null; orgId?: string },
): Membership | undefined {
	if (options.orgId) {
		const role = membershipRoleIn(options.orgId, userId);
		return role ? { orgId: options.orgId, role } : undefined;
	}
	if (options.activeOrganizationId) {
		const role = membershipRoleIn(options.activeOrganizationId, userId);
		if (role) return { orgId: options.activeOrganizationId, role };
	}
	return resolveMembership(sqlite, userId, { fallbackName: options.name, openSignup });
}

/**
 * REST authentication: a Yoal access key (`yoal_…`, IAM.md I14), a Better Auth API key
 * (`yoal_…`) that has not been migrated yet, a Yoal workload/STS token (IAM.md §7.3–§7.4), or
 * the session cookie.
 *
 * Access keys are tried first: `AccessKeyService.verify` accepts both Yoal's `sha256` rows and
 * migrated Better Auth rows (`hash_scheme = 'better-auth'`, spike S1), so a migrated key never
 * pays Better Auth's rate-limit/usage side effects. Anything it does not recognise falls back to
 * `verifyApiKey` for an `apikey` row the one-time migration has not copied. Neither path deletes
 * `apikey` rows. The dashboard (settings/api-keys) and CLI login (api/v1/cli/token) still mint
 * Better Auth rows; both stamp `metadata.orgId`, so a key stays in the org it was created in.
 * MCP OAuth tokens are audience-bound to `/mcp` and verified there, not accepted by the REST API.
 */
export async function principalFromRequest(request: Request): Promise<Principal | undefined> {
	const authorization = request.headers.get('authorization');
	if (authorization?.startsWith('Bearer ')) {
		const key = authorization.slice(7).trim();
		if (key.startsWith('yoal_')) {
			// The raw IP is only used for the CIDR check; the principal carries its hash.
			const verified = core.ctx.accessKeys.verify(key, { ip: clientIp(request) });
			if (verified) return principalFromAccessKey(verified, request);

			// A migrated row is authoritative even when `verify` rejected it (revoked, expired or
			// CIDR mismatch): falling back to Better Auth would revive a key Yoal just revoked.
			if (core.ctx.accessKeys.recognizes(key)) return undefined;

			// Not a migrated/Yoal access key: fall back to Better Auth for rows the one-time
			// migration has not copied yet (spike S1). New keys are Yoal-only.
			const result = await auth.api.verifyApiKey({ body: { key } }).catch(() => undefined);
			if (result?.valid && result.key) {
				const userId = result.key.referenceId;
				const metadata = parseMetadata(result.key.metadata);
				const granted = metadata.scopes ?? metadata.permissions;
				const principal = principalFromSession(userId, request, {
					kind: 'apiKey',
					granted: Array.isArray(granted) ? granted : undefined,
					// Keys created since I5 carry the org they were minted in, so switching orgs or
					// joining another one never moves an existing key (IAM.md I5, I14).
					orgId: typeof metadata.orgId === 'string' ? metadata.orgId : undefined,
				});
				if (!principal) return undefined;
				principal.keyId = result.key.id;
				return principal;
			}
			return undefined;
		}

		// A Yoal workload or STS token. It names a service account and its org, and can only carry
		// the bindings that account holds, narrowed by the token's own scope/resources.
		return principalFromYoalBearer(key, request, {
			workloadAudiences: [WORKLOAD_IDENTITY_AUDIENCE],
			stsAudiences: [WORKLOAD_IDENTITY_AUDIENCE, core.ctx.config.platformOrigin],
		});
	}

	const session = await auth.api.getSession({ headers: request.headers });
	if (!session?.user) return undefined;
	return principalFromSession(session.user.id, request, {
		name: session.user.name ?? undefined,
		activeOrganizationId: session.session.activeOrganizationId,
		session: session.session,
	});
}

/**
 * A workload or STS bearer token, for the surfaces that accept one (REST, MCP, the registry
 * realm). The token must be signed by Yoal's ring, unexpired, issued by the platform, and carry
 * one of the accepted audiences; its service account must still exist in the org it names.
 * Returns undefined for anything else, so a caller can fall back to its own credential path.
 */
export async function principalFromYoalBearer(
	token: string,
	request: Request,
	audiences: YoalTokenAudiences = {},
): Promise<Principal | undefined> {
	const identity = await verifyYoalToken(core.ctx, token, audiences);
	if (!identity) return undefined;
	return {
		...serviceAccountPrincipalFromYoalToken(core.ctx, identity),
		ipHash: hashIp(request),
	};
}

/** What the key names as its limit. Absent when it names none, so an unlimited key stays unlimited. */
function keyRestriction(verified: Pick<AccessKeyVerification, 'permissions' | 'resources'>): Restriction | undefined {
	if (!verified.permissions && !verified.resources) return undefined;
	return {
		...(verified.permissions ? { permissions: verified.permissions } : {}),
		...(verified.resources ? { resources: verified.resources } : {}),
	};
}

/**
 * Build a principal from a verified access-key row. A user key is the user on an `apiKey`
 * credential, with the org role from the key's own org (never the user's first membership). A
 * service-account key acts as the account: its permissions are the bindings compiled for it,
 * narrowed by the key's restriction.
 */
function principalFromAccessKey(
	verified: AccessKeyVerification,
	request: Request,
): Principal | undefined {
	if (verified.principalType === 'serviceAccount') {
		const shell: Principal = {
			kind: 'serviceAccount',
			userId: verified.principalId,
			orgId: verified.orgId,
			role: 'viewer',
			permissions: new Set<Permission>(),
		};
		const bound = new Set<Permission>(core.ctx.iam.compiledFor(shell).index.keys());
		const ceiling = verified.permissions ? new Set<Permission>(verified.permissions) : undefined;
		const restriction = keyRestriction(verified);
		return {
			...shell,
			...(restriction ? { restriction } : {}),
			permissions: new Set([...bound].filter((permission) => !ceiling || ceiling.has(permission))),
			credential: 'apiKey',
			keyId: verified.keyId,
			ipHash: hashIp(request),
		};
	}

	const role = membershipRoleIn(verified.orgId, verified.principalId);
	// A key outlives its owner's membership only until the next request: no member row, no access.
	if (!role) return undefined;
	// A person's permission limit already travels as `granted`, which the engine enforces, except for
	// a guest, whose access is all bindings. A resource limit always has to be carried (D541), and
	// it leaves no room for the platform: that is no project's.
	const restriction = keyRestriction(role === 'guest' ? verified : { resources: verified.resources });
	const principal = buildPrincipal({
		userId: verified.principalId,
		orgId: verified.orgId,
		role,
		kind: 'apiKey',
		granted: verified.permissions,
		keyId: verified.keyId,
		ipHash: hashIp(request),
		platformAdmin: !verified.resources && isPlatformAdminUser(sqlite, verified.principalId),
	});
	return restriction ? { ...principal, restriction } : principal;
}

function parseMetadata(metadata: unknown): { scopes?: string[]; permissions?: string[]; orgId?: string } {
	if (!metadata) return {};
	if (typeof metadata === 'string') {
		try {
			return JSON.parse(metadata) as { scopes?: string[]; permissions?: string[]; orgId?: string };
		} catch {
			return {};
		}
	}
	if (typeof metadata === 'object')
		return metadata as { scopes?: string[]; permissions?: string[]; orgId?: string };
	return {};
}

/**
 * MCP principal: scopes from the JWT ∩ the user's current org role (DESIGN §6.3). A workload or
 * STS token has no user to resolve, so the route verifies it and passes the built service-account
 * principal through `authInfo.extra.principal`.
 */
export function principalFromMcp(authInfo: AuthInfo | undefined, request: Request): Principal | undefined {
	if (!authInfo) return undefined;
	const injected = injectedPrincipal(authInfo);
	if (injected) return injected;
	const userId = String(authInfo.extra?.sub ?? '');
	if (!userId) return undefined;
	// The consent screen records the org the grant is for (docs/ORGANISATIONS.md O3). A grant whose
	// org the user has since left resolves to nothing, never to another of their orgs.
	const grantOrg = authInfo.clientId ? mcpGrantOrg(sqlite, userId, authInfo.clientId) : undefined;
	const membership = grantOrg
		? membershipIn(sqlite, grantOrg, userId)
		: resolveMembership(sqlite, userId, { openSignup });
	if (!membership) return undefined;
	// D487: the org's MCP grant policy. `block` refuses grants made after it was set; `read-only`
	// narrows every grant, old or new, to read-risk scopes.
	const policy = core.authPolicy.forOrg(membership.orgId);
	if (authInfo.clientId && mcpGrantRefused(policy, mcpConsentCreatedAt(userId, authInfo.clientId)))
		return undefined;
	const granted = new Set<string>(capMcpScopes(policy, authInfo.scopes ?? []));
	const permissions = effectivePermissions(granted, membership.role as Role);
	return buildPrincipal({
		userId,
		orgId: membership.orgId,
		role: membership.role,
		kind: 'mcp',
		granted: [...permissions],
		clientId: authInfo.clientId,
		ipHash: hashIp(request),
		platformAdmin: isPlatformAdminUser(sqlite, userId),
	});
}

/**
 * An API key (`Authorization: Bearer yoal_…`) on `/mcp` (D540), for agents that cannot sign in with
 * OAuth. The same key checks as REST, then narrowed to what a key may do over MCP. `refused` names
 * which of the two said no, because the person can fix one by making a new key and the other not.
 */
export async function principalFromMcpKey(request: Request): Promise<{ principal: Principal } | { refused: 'key' | 'policy' }> {
	const principal = await principalFromRequest(request);
	const grant = principal?.keyId ? core.ctx.accessKeys.grant(principal.keyId) : undefined;
	if (!principal || !grant) return { refused: 'key' };
	const narrowed = mcpKeyPrincipal(principal, core.authPolicy.forOrg(principal.orgId), grant);
	return narrowed ? { principal: narrowed } : { refused: 'policy' };
}

/** When this user consented to the client, in ms; null when unknown (D487). */
function mcpConsentCreatedAt(userId: string, clientId: string): number | null {
	try {
		const row = sqlite
			.query<{ createdAt: string | number | null }, [string, string]>(
				'SELECT createdAt FROM oauthConsent WHERE userId = ? AND clientId = ? ORDER BY createdAt DESC LIMIT 1'
			)
			.get(userId, clientId);
		if (!row?.createdAt) return null;
		const at = typeof row.createdAt === 'number' ? row.createdAt : Date.parse(row.createdAt);
		return Number.isFinite(at) ? at : null;
	} catch {
		return null;
	}
}

/** A principal the MCP route already built from an API key or a verified workload/STS token. */
function injectedPrincipal(authInfo: AuthInfo): Principal | undefined {
	const value = authInfo.extra?.principal;
	if (!value || typeof value !== 'object') return undefined;
	const principal = value as Partial<Principal>;
	if (typeof principal.userId !== 'string' || typeof principal.orgId !== 'string') return undefined;
	if (typeof principal.kind !== 'string' || !(principal.permissions instanceof Set)) return undefined;
	return principal as Principal;
}

/** Throws a 401 response for API routes. */
export function requirePrincipal(event: RequestEvent): Principal {
	const principal = event.locals.principal as Principal | undefined;
	if (!principal) throw new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
	return principal;
}

export function isPermissionList(values: unknown): values is Permission[] {
	return Array.isArray(values) && values.every((value) => typeof value === 'string' && isPermission(value));
}

export function rolePermissions(role: Role): readonly Permission[] {
	return roleDefinitions[role];
}
