import { json } from '@sveltejs/kit';
import { core } from '#lib/server/core.js';
import { rollbackFacts } from '#lib/server/self-update.js';
import type { RequestHandler } from './$types';

/**
 * The latest platform rollback (D450), read on its own: the updates page polls this while a
 * rollback waits for the control node's agent, instead of re-running its whole load (preflight and
 * snapshot listing included) on every tick.
 */
export const GET: RequestHandler = ({ locals }) => {
	const principal = locals.principal;
	if (!principal || !core.ctx.platformIam.can(principal, 'platform:updates'))
		return json({ message: 'Forbidden' }, { status: 403 });
	return json(
		{ current: core.platformRollbacks.current(principal, rollbackFacts()) },
		{ headers: { 'cache-control': 'no-store' } }
	);
};
