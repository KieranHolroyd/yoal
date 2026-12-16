import type { Database } from 'bun:sqlite';

/**
 * Sessions follow membership (D484). When someone is removed from an organisation, or their role
 * there is reduced, every session of theirs that is working in that organisation is deleted, so a
 * browser tab opened with the old access cannot keep using it until the session expires. Sessions
 * active in their other organisations are left alone. Keys and MCP grants already resolve the
 * role on every request (`granted ∩ role`), so they need nothing here.
 */
const ROLE_RANK: Record<string, number> = { guest: 0, viewer: 1, deployer: 2, admin: 3, owner: 4 };

/** A lower built-in role than before. Unknown (custom) role names count as a reduction. */
export function isRoleReduction(previous: string | null | undefined, next: string | null | undefined): boolean {
	const before = ROLE_RANK[String(previous ?? '')];
	const after = ROLE_RANK[String(next ?? '')];
	if (before === undefined) return false;
	if (after === undefined) return true;
	return after < before;
}

/** Delete the user's sessions whose active organisation is `orgId`. Returns how many ended. */
export function revokeOrgSessions(db: Database, userId: string, orgId: string): number {
	try {
		return db.run('DELETE FROM session WHERE userId = ? AND activeOrganizationId = ?', [userId, orgId]).changes;
	} catch (error) {
		// The auth tables are not migrated (tests, a half-set-up install): nothing to revoke.
		if (String(error).includes('no such table')) return 0;
		throw error;
	}
}
