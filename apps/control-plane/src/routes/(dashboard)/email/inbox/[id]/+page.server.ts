import { error, fail, redirect } from '@sveltejs/kit';
import { CoreError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, toFormFailure } from '../../../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

/** One received message. The page marks it read once shown: a load also runs when a link is hovered. */
export const load: PageServerLoad = async ({ locals, params }) => {
	try {
		return {
			message: await core.email.inbound.get(locals.principal!, params.id),
			crumbLabel: null
		};
	} catch (caught) {
		if (caught instanceof CoreError) error(caught.status, caught.message);
		throw caught;
	}
};

export const actions: Actions = {
	read: async ({ request, locals, params }) => {
		const read = formBoolean(await request.formData(), 'read');
		try {
			core.email.inbound.update(locals.principal!, params.id, { read });
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		return { success: read ? 'Marked as read.' : 'Marked as unread.' };
	},

	delete: async ({ locals, params }) => {
		try {
			await core.email.inbound.delete(locals.principal!, params.id);
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		redirect(303, '/email/inbox');
	}
};
