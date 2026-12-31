import type { EmailInboxView } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/** Received mail, newest first (docs/EMAIL.md §6.4). Every call needs `email:inbox`. */
export const load: PageServerLoad = ({ locals, url }) => {
	const filters = {
		q: (url.searchParams.get('q') ?? '').trim(),
		unread: url.searchParams.get('unread') === '1',
		before: url.searchParams.get('before') ?? ''
	};
	let inbox: EmailInboxView | null = null;
	if (core.ctx.iam.can(locals.principal!, 'email:inbox', { type: 'org' }))
		inbox = core.email.inbound.list(locals.principal!, {
			...(filters.q ? { search: filters.q } : {}),
			...(filters.unread ? { unread: true } : {}),
			// A hand-edited cursor opens the first page rather than an error.
			...(/^\d{1,16}\.ei_[a-z0-9]{8,64}$/.test(filters.before) ? { before: filters.before } : {})
		});
	return { inbox, filters };
};
