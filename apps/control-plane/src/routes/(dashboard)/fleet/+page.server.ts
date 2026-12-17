import { fail } from '@sveltejs/kit';
import { packingStrategies } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../_lib/errors.js';
import { navHints } from '../settings/_lib/hints.server.js';
import type { Actions, PageServerLoad } from './$types';

/** Fleet capacity and links (docs/CLUSTERING.md §3.10, §4.6). Platform admins only. */
export const load: PageServerLoad = ({ locals, depends }) => {
	depends('yoal:fleet');
	const principal = locals.principal!;
	// Counts and status dots for the Platform pane, which this page opens (D317).
	const hints = navHints(principal);
	// The doctor needs `platform:ha` and the role map `platform:read`; each is null without it (D440, D444).
	const doctor = readOrNull(() => core.fleetDoctor.report(principal));
	// HA mode off (D519): no HA role map on a single-host install.
	const roles = core.ctx.cluster.haModeEnabled() ? readOrNull(() => core.haRoles.view(principal)) : null;
	try {
		return { hints, scheduling: core.scheduling.view(principal), links: core.links.view(principal), doctor, roles, denied: false };
	} catch {
		return { hints, scheduling: null, links: null, doctor, roles, denied: true };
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
	rebalance: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const strategy = formString(data, 'strategy');
		try {
			const result = core.scheduling.rebalance(principal, {
				apply: true,
				...(packingStrategies.includes(strategy as (typeof packingStrategies)[number])
					? { strategy: strategy as (typeof packingStrategies)[number] }
					: {}),
			});
			if (result.moved.length === 0)
				return fail(409, { message: result.skipped[0]?.reason ?? 'Nothing to move: the fleet is already in this shape.' });
			return {
				success: `${result.moved.length} move${result.moved.length === 1 ? '' : 's'} started${
					result.skipped.length ? `; ${result.skipped.length} skipped` : ''
				}.`,
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	strategy: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			core.cluster.update(principal, {
				scheduling: {
					strategy: formString(data, 'strategy'),
					autoRebalance: formBoolean(data, 'autoRebalance'),
				},
			});
			return { success: 'Scheduling settings saved.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	move: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const node = formString(data, 'node');
		try {
			const result = core.scheduling.move(principal, formString(data, 'project'), node ? { node } : {});
			return { success: `${result.project} is moving to ${result.to.name}.` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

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
