import { fail } from '@sveltejs/kit';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../../_lib/errors.js';
import { requireOwnerPage } from '../_platform.server.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Platform → Usage reporting (docs/USAGE-ANALYTICS.md, D211).
 *
 * Off by default. The page shows the exact ping before it is sent, because the collector and the
 * wire format are open source: an operator should never have to trust a description of what leaves
 * their server.
 *
 * It also shows which dashboard pages people open here (D527), counted only once somebody shares
 * them in the report or switches counting on. Sharing those counts is a question of its own for an install that opted in before them.
 */

export const load: PageServerLoad = ({ locals }) => {
	const principal = requireOwnerPage(locals);
	return {
		usageAnalytics: core.usageAnalytics.view(principal),
		pageOpenings: core.pageOpenings.view(principal),
		sourceUrl: 'https://github.com/KieranHolroyd/yoal/blob/main/docs/USAGE-ANALYTICS.md'
	};
};

export const actions: Actions = {
	/** Save the opt-in and, if the operator wants one, a different collector endpoint. */
	save: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		try {
			const endpoint = data.has('endpoint') ? formString(data, 'endpoint') : undefined;
			const view = core.usageAnalytics.setEnabled(principal, {
				enabled: formBoolean(data, 'enabled'),
				...(endpoint === undefined ? {} : { endpoint })
			});
			return {
				success: view.enabled
					? 'Thanks — anonymous usage data is on. The first ping goes out within a minute, then once a day.'
					: 'Anonymous usage data is off. Nothing else is sent.'
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	/** Share page openings in the report, or stop (D527). */
	pages: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const included = formBoolean(await request.formData(), 'included');
		try {
			core.usageAnalytics.setPagesIncluded(principal, included);
			return {
				success: included
					? 'Page openings are part of the report from the next ping.'
					: 'Page openings are not sent. The rest of the report is unchanged.'
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	/** Count page openings on this install, or stop (D527). */
	counting: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const counting = formBoolean(await request.formData(), 'counting');
		try {
			core.pageOpenings.setCounting(principal, counting);
			return {
				success: counting ? 'Page openings are counted.' : 'Page openings are not counted.'
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	/** Delete every page count (D527). */
	clearPages: ({ locals }) => {
		const principal = requireOwnerPage(locals);
		try {
			core.pageOpenings.clear(principal);
			return { success: 'Page counts cleared.' };
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	/** Send one ping now, so "it works" is observable rather than a promise. */
	send: async ({ locals }) => {
		const principal = requireOwnerPage(locals);
		const view = core.usageAnalytics.view(principal);
		if (!view.enabled)
			return fail(409, { message: 'Turn anonymous usage data on before sending a ping.' });
		const result = await core.usageAnalytics.send();
		if (!result.sent)
			return fail(502, {
				message: `The collector could not be reached: ${result.error ?? 'unknown error'}`
			});
		return { success: 'Ping sent. Thank you.' };
	}
};
