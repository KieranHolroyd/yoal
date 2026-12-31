import { allPermissions, permissionCatalog, type Permission, type Principal } from '@yoal/contracts';
import { CoreError } from '../errors.ts';
import { capMcpScopes, mcpGrantRefused, type OrgAuthPolicy } from './auth-policy.ts';

/**
 * The catalog's `mcp: false` as a check-time rule for one call site (IAM.md, D29/D53).
 *
 * The catalog keeps such permissions off the MCP consent screen, but an MCP principal's grant can
 * still carry one (an owner-role token, a future custom role). Call sites where a model must never
 * act, even when it holds the permission, call this after `iam.require`. Living here keeps
 * principal-kind logic inside the IAM module (`scripts/lint-iam.ts`).
 */
export function refuseIfMcpDenied(principal: Principal, permission: Permission, message: string): void {
	if (principal.kind !== 'mcp') return;
	if (permissionCatalog[permission].mcp) return;
	throw new CoreError('forbidden', message, 403);
}

/**
 * What an API key may do over MCP (D540), for agents that cannot sign in with OAuth and take a
 * pasted `Authorization` value instead. The key keeps its own ceiling and loses:
 *
 * - whatever the catalog keeps off MCP, credential reveals included;
 * - whatever a token may not hold. That covers the writes OAuth clients get after a confirmation
 *   (`mcpConfirmedWrites`): the holder of a key could answer the confirmation itself;
 * - everything platform-wide, reads included: a key names organisation permissions, and its owner
 *   being a platform admin must not hand an agent the nodes and logs of every organisation;
 * - under a `read-only` organisation policy, everything but reads (D487).
 *
 * `undefined` when the organisation blocks new MCP connections and the key was made after that. The
 * ceiling is a `restriction`, which the engine enforces for people and service accounts alike.
 */
export function mcpKeyPrincipal(
	principal: Principal,
	policy: Pick<OrgAuthPolicy, 'mcpGrants' | 'mcpGrantsChangedAt'>,
	grant: { createdAt: number | null; permissions?: readonly Permission[]; resources?: readonly string[] },
): Principal | undefined {
	if (mcpGrantRefused(policy, grant.createdAt)) return undefined;
	const allowed = capMcpScopes(policy, allPermissions).filter(
		(permission) =>
			permissionCatalog[permission].mcp &&
			permissionCatalog[permission].tokens === 'allow' &&
			(!grant.permissions || grant.permissions.includes(permission)),
	);
	return {
		...principal,
		// A person's key is that person over MCP, so every rule for MCP callers applies to it.
		kind: principal.kind === 'apiKey' ? 'mcp' : principal.kind,
		platformAdmin: false,
		permissions: new Set(allowed.filter((permission) => principal.permissions.has(permission))),
		restriction: { permissions: allowed, ...(grant.resources ? { resources: [...grant.resources] } : {}) },
	};
}
