import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Received mail, newest first (EMAIL.md §6.4): `?domain=&recipient=&search=&unread=true&limit=&before=`.
 * `before` takes the previous page's `nextBefore`; `after` takes `nextAfter` and gives only what was
 * stored since, oldest first.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const params = event.url.searchParams;
		const limit = Number(params.get('limit') || Number.NaN);
		const text = (key: 'domain' | 'recipient' | 'search' | 'before' | 'after') => {
			const value = params.get(key);
			return value ? { [key]: value } : {};
		};
		return core.email.inbound.list(requirePrincipal(event), {
			...text('domain'),
			...text('recipient'),
			...text('search'),
			...text('before'),
			...text('after'),
			...(params.get('unread') === 'true' ? { unread: true } : {}),
			...(Number.isFinite(limit) ? { limit } : {})
		});
	});
