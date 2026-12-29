import { fail } from '@sveltejs/kit';
import { packingStrategies } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../_lib/errors.js';
import { navHints } from '../settings/_lib/hints.server.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Capacity (D473): each server's and the fleet's memory, disk and CPU, the largest holders, recent
 * placement refusals, and how evenly the work is spread with the moves that would even it out
 * (docs/CLUSTERING.md §3.10). Platform viewers only.
 */
export const load: PageServerLoad = ({ locals, depends }) => {
	depends('yoal:capacity');
	const principal = locals.principal!;
	// Counts and status dots for the System pane, which this page opens (D317).
	const hints = navHints(principal);
	try {
		return {
			hints,
			overview: core.workloads.capacityOverview(principal),
			scheduling: schedulingView(principal),
			denied: false
		};
	} catch {
		return { hints, overview: null, scheduling: null, denied: true };
	}
};

/** Null for a viewer who may see capacity but not placement; the page then leaves the card out. */
function schedulingView(principal: NonNullable<App.Locals['principal']>) {
	try {
		return core.scheduling.view(principal);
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
					: {})
			});
			if (result.moved.length === 0)
				return fail(409, {
					message:
						result.skipped[0]?.reason ?? 'Nothing to move: the fleet is already in this shape.'
				});
			return {
				success: `${result.moved.length} move${result.moved.length === 1 ? '' : 's'} started${
					result.skipped.length ? `; ${result.skipped.length} skipped` : ''
				}.`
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
					autoRebalance: formBoolean(data, 'autoRebalance')
				}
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
			const result = core.scheduling.move(
				principal,
				formString(data, 'project'),
				node ? { node } : {}
			);
			return { success: `${result.project} is moving to ${result.to.name}.` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	}
};
