import { fail } from '@sveltejs/kit';
import { core } from '#lib/server/core.js';
import { failStatus, formString, toFormFailure } from '../_lib/errors.js';
import { navHints } from '../settings/_lib/hints.server.js';
import type { Actions, PageServerLoad } from './$types';

/** Connections between servers (docs/CLUSTERING.md §4.6), with the fleet checks. Platform admins only. */
export const load: PageServerLoad = ({ locals, depends }) => {
	depends('yoal:fleet');
	const principal = locals.principal!;
	// Counts and status dots for the System pane, which this page opens (D317).
	const hints = navHints(principal);
	// The doctor needs `platform:ha` and the role map `platform:read`; each is null without it (D440, D444).
	const doctor = readOrNull(() => core.fleetDoctor.report(principal));
	// HA mode off (D519): no HA role map on a single-host install.
	const roles = core.ctx.cluster.haModeEnabled() ? readOrNull(() => core.haRoles.view(principal)) : null;
	try {
		return { hints, links: core.links.view(principal), doctor, roles, denied: false };
	} catch {
		return { hints, links: null, doctor, roles, denied: true };
	}
};

function readOrNull<T>(read: () => T): T | null {
	try {
		return read();
	} catch {
		return null;
	}
}

export const actions: Actions = {
	linkTest: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const from = formString(data, 'from');
		const to = formString(data, 'to');
		try {
			const result = core.links.start(principal, { ...(from ? { from } : {}), ...(to ? { to } : {}) });
			if (result.queued.length === 0)
				return fail(409, { message: result.skipped[0]?.reason ?? 'No link could be tested.' });
			return { success: `${result.queued.length} link test${result.queued.length === 1 ? '' : 's'} queued.` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},
};
