import { afterNavigate } from '$app/navigation';
import { resolve } from '$app/paths';
import { page } from '$app/state';
import { openingAfter, placeOf, type Place } from './page-openings.js';

/** Whether this document was loaded with the browser's reload button. */
function reloadedDocument(): boolean {
	const [entry] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
	return entry?.type === 'reload';
}

/**
 * Tell the server which page was just opened (D527). Call once, from the dashboard layout.
 *
 * `afterNavigate` runs once per finished navigation, so hover preloads, data refreshes and form
 * actions never get here, and neither does a tab that just sits open. Only the page's key is sent.
 */
export function countOpenings(counting: () => boolean): void {
	let here: Place | null = null;
	afterNavigate(({ type }) => {
		// From `page`, not the event's `to`: on a full load SvelteKit leaves the route out of `to`.
		// A page that answered with an error did not open.
		const place = page.error ? null : placeOf(page.route.id, page.params);
		const opened = openingAfter(here, place, {
			reloaded: type === 'enter' && reloadedDocument()
		});
		here = place;
		if (!opened || !counting()) return;
		void fetch(resolve('/(dashboard)/page-openings'), {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ page: opened }),
			// Survives the person closing the tab straight away.
			keepalive: true
		}).catch(() => {
			// A lost count is not worth telling anybody about.
		});
	});
}
