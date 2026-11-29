import { fail, redirect } from '@sveltejs/kit';
import { core } from '#lib/server/core.js';
import { afterOrgCreated, creatorPrincipal } from '#lib/server/orgs.js';
import { sqlite } from '#lib/server/db.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Signed in but in no organisation (docs/ORGANISATIONS.md §5): an invitee who has not accepted yet,
 * or someone whose last org was deleted or who left it. Lists the invitations waiting for their
 * address and, when the platform allows it, creates an organisation.
 */
export const load: PageServerLoad = ({ locals, url }) => {
	if (!locals.user) redirect(303, `/login?redirect=${encodeURIComponent(url.pathname)}`);
	if (locals.principal) redirect(303, '/overview');
	const principal = creatorPrincipal(locals)!;
	let invitations: Array<{ id: string; orgName: string; role: string | null }> = [];
	try {
		invitations = sqlite
			.query<{ id: string; orgName: string; role: string | null }, [string, string]>(
				`SELECT i.id, o.name AS orgName, i.role
				   FROM invitation i JOIN organization o ON o.id = i.organizationId
				  WHERE lower(i.email) = ? AND i.status = 'pending' AND i.expiresAt > ?
				  ORDER BY i.createdAt DESC`
			)
			.all((locals.user.email ?? '').toLowerCase(), new Date().toISOString());
	} catch {
		// Auth tables not ready.
	}
	return {
		email: locals.user.email ?? null,
		invitations,
		allowance: core.orgs.allowance(principal)
	};
};

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const principal = creatorPrincipal(locals);
		if (!principal) return fail(401, { message: 'Sign in first.' });
		const data = await request.formData();
		try {
			const created = core.orgs.create(principal, { name: String(data.get('name') ?? '') });
			await afterOrgCreated(created, principal.userId, request.headers);
		} catch (cause) {
			return fail(403, {
				message: cause instanceof Error ? cause.message : 'Could not create the organisation.'
			});
		}
		redirect(303, '/overview');
	}
};
