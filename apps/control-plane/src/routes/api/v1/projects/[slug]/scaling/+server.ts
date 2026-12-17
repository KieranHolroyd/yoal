import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * The scaling view of one app (the Scaling tab's data, `ScalingView`), read on its own so the tab
 * can poll it while copies start, without re-running the whole project page load. Static sites
 * have no copies and answer `null`, as the page load does.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		if (project.runtime === 'static') return null;
		return core.scaling.view(principal, project);
	});
