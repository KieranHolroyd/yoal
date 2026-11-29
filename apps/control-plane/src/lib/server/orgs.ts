import type { OrgCreated, Principal } from '@yoal/contracts';
import { buildPrincipal, isPlatformAdminUser } from '@yoal/core';
import { auth } from './auth';
import { platformOrigin } from './config';
import { core } from './core';
import { sqlite } from './db';
import { sendInviteEmail } from './email';
import { rememberOrganization } from './org-membership';

/**
 * Dashboard glue for the organisation lifecycle (docs/ORGANISATIONS.md). The rules live in
 * `core.orgs`; this file only turns a signed-in user into the principal those rules check, and
 * does the follow-ups that need Better Auth or the mailer.
 */

/**
 * The principal to create an org as. A user who is in no org yet (an invitee, or someone whose
 * last org was deleted) has no `locals.principal`; they still act from their own session.
 */
export function creatorPrincipal(locals: App.Locals): Principal | undefined {
	if (locals.principal) return locals.principal;
	const user = locals.user;
	if (!user || !locals.session) return undefined;
	return buildPrincipal({
		kind: 'user',
		userId: user.id,
		orgId: '',
		role: 'viewer',
		platformAdmin: isPlatformAdminUser(sqlite, user.id)
	});
}

/**
 * After `core.orgs.create`: email the owner invitation when the org was made for someone else,
 * otherwise move the creator's session into the new org so the next page is already there.
 */
export async function afterOrgCreated(
	created: OrgCreated,
	userId: string,
	headers: Headers
): Promise<void> {
	if (created.invitation) {
		await sendInviteEmail(
			created.invitation.email,
			created.name,
			`${platformOrigin}/accept-invitation/${created.invitation.id}`
		).catch((error) => console.error('[orgs] could not send the owner invitation:', error));
		return;
	}
	try {
		await auth.api.setActiveOrganization({ body: { organizationId: created.id }, headers });
	} catch (error) {
		// The org exists either way; the switcher reaches it.
		console.error('[orgs] could not switch to the new organisation:', error);
	}
	rememberOrganization(userId, created.id);
}

/** Move the caller's session to another org (after leaving one), or clear it when none is left. */
export async function switchSessionTo(orgId: string | null, headers: Headers): Promise<void> {
	try {
		await auth.api.setActiveOrganization({ body: { organizationId: orgId }, headers });
	} catch {
		// `org-lifecycle` already pointed the session row at the next org; this only refreshes the cookie cache.
	}
}

export { core };
