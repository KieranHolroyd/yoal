import { redirect } from '@sveltejs/kit';
import { defaultAgentScopes, destructivePermissions, isPermission } from '@yoal/contracts';
import type { PageServerLoad } from './$types';
import { listMemberships, preferredOrganizationId } from '#lib/server/org-membership.js';

export const load: PageServerLoad = ({ locals, url }) => {
	if (!locals.user) redirect(303, `/login?${url.searchParams}`);
	const requested = (url.searchParams.get('scope') ?? '').split(' ').filter(Boolean);
	// The grant is for one org (docs/ORGANISATIONS.md O3): default to the one the caller is working in.
	const orgs = listMemberships(locals.user.id).map((org) => ({
		id: org.id,
		name: org.name,
		role: org.role
	}));
	const active =
		locals.session?.activeOrganizationId ?? preferredOrganizationId(locals.user.id) ?? null;
	return {
		orgs,
		defaultOrgId: orgs.some((org) => org.id === active) ? active : (orgs[0]?.id ?? null),
		clientId: url.searchParams.get('client_id') ?? '',
		scopes: requested.map((scope) => ({
			scope,
			permission: isPermission(scope),
			destructive: (destructivePermissions as readonly string[]).includes(scope),
			// Pre-tick identity scopes and deployer-level permissions; destructive ones stay unticked.
			checked: !isPermission(scope) || (defaultAgentScopes as readonly string[]).includes(scope)
		}))
	};
};
