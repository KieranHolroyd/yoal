import { navHints } from './_lib/hints.server.js';
import type { LayoutServerLoad } from './$types';

/**
 * The counts and status dots of the Settings and System panes. The backup check inside is
 * streamed, not awaited (see `navHints`); pages outside this layout that open the System pane
 * return the same `hints` from their own loads.
 */
export const load: LayoutServerLoad = ({ locals }) => ({
	hints: navHints(locals.principal!, { fresh: true })
});
