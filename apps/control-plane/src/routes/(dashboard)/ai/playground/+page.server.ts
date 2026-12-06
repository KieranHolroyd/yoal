import { routeChoices } from '../_lib/area.server.js';
import type { PageServerLoad } from './$types';

/** Build a request for any route and task, ready to paste into an app (docs/AI.md §4.1). */
export const load: PageServerLoad = async ({ locals }) => ({
	choices: routeChoices(locals.principal!)
});
