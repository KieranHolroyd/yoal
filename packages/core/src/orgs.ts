import type { Database } from 'bun:sqlite';
import type { Permission, Principal, Role } from '@yoal/contracts';
import { RESERVED_SLUGS, roles as roleDefinitions } from '@yoal/contracts';
import { ConflictError, ForbiddenError, ValidationError } from './errors.ts';
import { newId } from './util.ts';

/**
 * Org membership lives in Better Auth's `organization`/`member` tables (D9). The control plane
 * resolves a session into a Principal here; the MCP and API paths use the same function so no
 * surface can out-perform another.
 */
export interface Membership {
	orgId: string;
	role: Role;
}

export function isRole(value: string): value is Role {
	return value in roleDefinitions;
}

/** The caller's membership in one specific org; `undefined` when they are not a member of it. */
export function membershipIn(sqlite: Database, orgId: string, userId: string): Membership | undefined {
	try {
		const row = sqlite
			.query<{ role: string }, [string, string]>('SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1')
			.get(orgId, userId);
		if (!row) return undefined;
		return { orgId, role: isRole(row.role) ? row.role : 'viewer' };
	} catch {
		// Auth tables not present (unit tests / bootstrapping before migrations).
		return undefined;
	}
}

/**
 * The org to act in when the credential names none (docs/ORGANISATIONS.md §4, O2): the org the
 * caller last used (`user.lastOrganizationId`) while they are still a member of it, else their
 * oldest membership. Only interactive and bootstrap paths may use this; a key, an MCP grant or a
 * stored operation always names its org and checks membership with `membershipIn`.
 */
export function preferredMembership(sqlite: Database, userId: string): Membership | undefined {
	try {
		const preferred = sqlite
			.query<{ organizationId: string; role: string }, [string]>(
				`SELECT m.organizationId, m.role
				   FROM user u
				   JOIN member m ON m.userId = u.id AND m.organizationId = u.lastOrganizationId
				  WHERE u.id = ?
				  LIMIT 1`,
			)
			.get(userId);
		if (preferred) return { orgId: preferred.organizationId, role: isRole(preferred.role) ? preferred.role : 'viewer' };
	} catch {
		// No `user` table (unit tests) or no `lastOrganizationId` column yet.
	}
	try {
		const row = sqlite
			.query<{ organizationId: string; role: string }, [string]>(
				'SELECT organizationId, role FROM member WHERE userId = ? ORDER BY createdAt ASC LIMIT 1',
			)
			.get(userId);
		if (!row) return undefined;
		return { orgId: row.organizationId, role: isRole(row.role) ? row.role : 'viewer' };
	} catch {
		// Auth tables not present (unit tests / bootstrapping before migrations).
		return undefined;
	}
}

/**
 * The org an MCP consent was given for (docs/ORGANISATIONS.md O3). `undefined` for a grant made
 * before 0148, which then resolves in the caller's preferred org.
 */
export function mcpGrantOrg(sqlite: Database, userId: string, clientId: string): string | undefined {
	try {
		return (
			sqlite
				.query<{ org_id: string }, [string, string]>('SELECT org_id FROM mcp_grant_orgs WHERE user_id = ? AND client_id = ?')
				.get(userId, clientId)?.org_id ?? undefined
		);
	} catch {
		return undefined;
	}
}

/** Record the org chosen on the consent screen; a later consent for the same client replaces it. */
export function rememberMcpGrantOrg(sqlite: Database, input: { userId: string; clientId: string; orgId: string; now: number }): void {
	sqlite.run(
		`INSERT INTO mcp_grant_orgs (user_id, client_id, org_id, updated_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(user_id, client_id) DO UPDATE SET org_id = excluded.org_id, updated_at = excluded.updated_at`,
		[input.userId, input.clientId, input.orgId, input.now],
	);
}

/** Create a personal org with the user as owner (see `resolveMembership` for when). */
export function ensurePersonalOrg(sqlite: Database, userId: string, name = 'Personal'): Membership {
	const now = new Date();
	const orgId = newId('org_');
	const slug = `org-${orgId.slice(4, 16)}`;
	const firstOrg = !hasAnyOrganization(sqlite);
	sqlite.transaction(() => {
		sqlite.run('INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)', [
			orgId,
			name,
			slug,
			now.toISOString(),
		]);
		sqlite.run(
			'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)',
			[newId('mem_'), orgId, userId, 'owner', now.toISOString()],
		);
		// How the org came to be (docs/ORGANISATIONS.md O4); absent before migration 0148 runs.
		try {
			sqlite.run(
				`INSERT OR IGNORE INTO org_state (org_id, status, name, slug, created_by, created_via, updated_at)
				 VALUES (?, 'active', ?, ?, ?, ?, ?)`,
				[orgId, name, slug, userId, firstOrg ? 'setup' : 'open-signup', now.getTime()],
			);
		} catch {
			// No `org_state` table (unit tests that build only the auth tables).
		}
	})();
	return { orgId, role: 'owner' };
}

/**
 * A user's membership, creating a personal org only when that's safe:
 *  - bootstrap: no organization exists yet, so this is the first (owner) user, or
 *  - `openSignup`: self-service installs where every user gets their own org.
 *
 * On an invite-only install (D10) a user without a membership gets `undefined`: an invitee must
 * accept their invitation instead of silently landing in an auto-created org of their own.
 */
export function resolveMembership(
	sqlite: Database,
	userId: string,
	options: { fallbackName?: string; openSignup?: boolean } = {},
): Membership | undefined {
	const existing = preferredMembership(sqlite, userId);
	if (existing) return existing;
	if (options.openSignup || !hasAnyOrganization(sqlite))
		return ensurePersonalOrg(sqlite, userId, options.fallbackName);
	return undefined;
}

function hasAnyOrganization(sqlite: Database): boolean {
	try {
		return Boolean(sqlite.query('SELECT 1 FROM organization LIMIT 1').get());
	} catch {
		return false;
	}
}

/** Better Auth admin plugin: `user.role` is a comma-separated list; `admin` is the platform admin. */
export function isPlatformAdminUser(sqlite: Database, userId: string): boolean {
	try {
		const row = sqlite.query<{ role: string | null }, [string]>('SELECT role FROM user WHERE id = ?').get(userId);
		return (row?.role ?? '').split(',').some((role) => role.trim() === 'admin');
	} catch {
		return false;
	}
}

export function assertRoleCan(role: Role, permission: Permission): void {
	const allowed = new Set<string>(roleDefinitions[role]);
	if (!allowed.has(permission)) throw new ForbiddenError(permission);
}

/**
 * A token's effective permissions are always `granted scopes ∩ the user's current role`
 * (packages/contracts): revoking a role immediately narrows every token.
 */
export function buildPrincipal(input: {
	userId: string;
	orgId: string;
	role: Role;
	kind: Principal['kind'];
	granted?: Iterable<string>;
	clientId?: string;
	keyId?: string;
	ipHash?: string;
	platformAdmin?: boolean;
	credential?: Principal['credential'];
}): Principal {
	const rolePermissions = new Set<string>(roleDefinitions[input.role]);
	const granted = input.granted ? new Set(input.granted) : rolePermissions;
	const permissions = new Set(
		[...granted].filter((permission) => rolePermissions.has(permission)),
	) as Set<Permission>;
	return {
		kind: input.kind,
		userId: input.userId,
		orgId: input.orgId,
		role: input.role,
		permissions,
		clientId: input.clientId,
		keyId: input.keyId,
		ipHash: input.ipHash,
		platformAdmin: input.platformAdmin === true,
		// The credential a surface check needs: a session-backed `user`, a Better Auth key, an MCP
		// OAuth token, or the named internal actor. Machine kinds set theirs explicitly elsewhere.
		credential: input.credential ?? CREDENTIAL_BY_KIND[input.kind],
	};
}

/** The credential a principal kind proves itself with when the caller doesn't say (IAM.md §7.1). */
const CREDENTIAL_BY_KIND: Partial<Record<Principal['kind'], NonNullable<Principal['credential']>>> = {
	user: 'session',
	apiKey: 'apiKey',
	mcp: 'oauth',
	system: 'system',
	workload: 'workload',
	job: 'job',
	node: 'node',
};

/** A membership change requested from the dashboard (DESIGN §6.2 `member:*`). */
export type MemberChange =
	| { action: 'invite'; role: Role }
	| { action: 'update-role'; targetRole: Role; role: Role; self: boolean }
	| { action: 'remove'; targetRole: Role; self: boolean };

/**
 * Why `actorRole` may not make `change`, or `undefined` when it's allowed. The RBAC permission
 * itself (`member:invite` / `member:update-role` / `member:remove`) is checked separately; these
 * are the ownership rules on top: only owners grant or touch `owner`, and an org always keeps one.
 */
export function memberChangeError(actorRole: Role, change: MemberChange, ownerCount: number): string | undefined {
	const actorIsOwner = actorRole === 'owner';
	switch (change.action) {
		case 'invite':
			// Guests are project-scope members (IAM.md §8.2): they are invited from the project's
			// Access tab, which records the project binding the org invitation cannot express.
			if (change.role === 'guest')
				return 'Guests are invited from a project’s Access tab, not the organisation.';
			return change.role === 'owner' && !actorIsOwner ? 'Only owners can invite another owner.' : undefined;
		case 'update-role':
			if (change.role === change.targetRole) return 'That member already has this role.';
			// A guest promotes to an org role only through an explicit org binding. Allowing it here
			// would turn `member.role` into an org grant without anyone choosing a scope.
			if (change.targetRole === 'guest')
				return change.role === 'owner'
					? 'Promoting a guest to owner needs an explicit org binding. Grant it from Settings → People & access → Roles.'
					: 'A guest has project-only access. Manage their projects from the project’s Access tab.';
			if (change.role === 'guest')
				return 'A guest role is created by a project invitation, not by changing an org member.';
			if ((change.targetRole === 'owner' || change.role === 'owner') && !actorIsOwner)
				return 'Only owners can grant or change the owner role.';
			if (change.targetRole === 'owner' && ownerCount <= 1)
				return 'An organisation needs at least one owner. Make someone else an owner first.';
			return undefined;
		case 'remove':
			if (change.self) return 'You cannot remove yourself from the organisation here.';
			if (change.targetRole === 'owner' && !actorIsOwner) return 'Only owners can remove an owner.';
			if (change.targetRole === 'owner' && ownerCount <= 1)
				return 'An organisation needs at least one owner. Make someone else an owner first.';
			return undefined;
	}
}

/** Organisation slugs: lowercase letters, digits and single hyphens, 2–48 characters. */
const ORG_SLUG = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){1,47}$/;

/** Words no org may take as its slug, on top of the project list (docs/ORGANISATIONS.md O14). */
const RESERVED_ORG_SLUGS: ReadonlySet<string> = new Set([...RESERVED_SLUGS, 'platform', 'library', 'mirror', 'node']);

/** Why `slug` can't name an org, or `undefined` when it can. Uniqueness is checked separately. */
export function orgSlugProblem(slug: string): string | undefined {
	if (!ORG_SLUG.test(slug)) return 'The slug must be 2–48 lowercase letters, digits or single hyphens.';
	// The registry namespace is the org slug (REGISTRY.md): a tenant must not take a platform word.
	if (RESERVED_ORG_SLUGS.has(slug)) return `"${slug}" is reserved by the platform.`;
	return undefined;
}

/** Normalise an org name: trimmed, single spaces, 1–64 characters, no control characters. */
export function normaliseOrgName(raw: string): string {
	const name = raw.trim().replace(/\s+/g, ' ');
	if (name.length < 1 || name.length > 64 || /[\u0000-\u001f\u007f]/.test(name))
		throw new ValidationError('The name must be 1–64 characters.');
	return name;
}

/**
 * Rename the principal's organisation (Settings → General). Owners and admins only, from an
 * interactive session: Better Auth grants both `organization:update`. The slug names the org's
 * registry namespace (`<slug>/<repo>`, REGISTRY.md), so it can't change while the org owns
 * registry repositories (docs/ORGANISATIONS.md O13); no hostname is derived from it.
 */
export function renameOrganization(
	sqlite: Database,
	principal: Principal,
	input: { name: string; slug: string },
): { name: string; slug: string } {
	if (principal.credential !== 'session' || !principal.permissions.has('org:update'))
		throw new ForbiddenError('Only an owner or admin can rename the organisation.');
	const name = normaliseOrgName(input.name);
	const slug = input.slug.trim().toLowerCase();
	const current = sqlite
		.query<{ slug: string }, [string]>('SELECT slug FROM organization WHERE id = ?')
		.get(principal.orgId)?.slug;
	if (slug !== current) {
		const problem = orgSlugProblem(slug);
		if (problem) throw new ValidationError(problem);
		const taken = sqlite
			.query<{ id: string }, [string, string]>('SELECT id FROM organization WHERE slug = ? AND id != ?')
			.get(slug, principal.orgId);
		if (taken) throw new ConflictError(`The slug "${slug}" is already used by another organisation.`);
		const repositories = countRegistryRepositories(sqlite, principal.orgId);
		if (repositories > 0)
			throw new ConflictError(
				`The slug names your registry namespace and ${repositories} ${repositories === 1 ? 'repository uses' : 'repositories use'} it. Delete them first, or keep the slug.`,
			);
	}
	sqlite.run('UPDATE organization SET name = ?, slug = ? WHERE id = ?', [name, slug, principal.orgId]);
	return { name, slug };
}

function countRegistryRepositories(sqlite: Database, orgId: string): number {
	try {
		return (
			sqlite.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM registry_repositories WHERE org_id = ?').get(orgId)?.n ?? 0
		);
	} catch {
		return 0;
	}
}
