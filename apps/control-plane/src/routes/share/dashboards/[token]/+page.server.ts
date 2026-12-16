import { error } from '@sveltejs/kit';
import { CoreError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/**
 * A dashboard snapshot link (D433). Intentionally unauthenticated: the high-entropy token in the
 * URL is the capability, and the page shows only the data frozen when the link was made (it
 * never runs a query). Expired and revoked links are 410; unknown ones 404.
 */
export const load: PageServerLoad = ({ params, setHeaders }) => {
	// The token is a credential: keep it out of caches, search engines and other sites' Referer.
	setHeaders({
		'cache-control': 'no-store',
		'referrer-policy': 'no-referrer',
		'x-robots-tag': 'noindex'
	});
	try {
		return { snapshot: core.observability.snapshots.view(params.token) };
	} catch (cause) {
		if (cause instanceof CoreError && (cause.status === 404 || cause.status === 410))
			error(cause.status, cause.message);
		throw cause;
	}
};
