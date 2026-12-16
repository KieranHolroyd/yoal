import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * The fleet doctor (D440): one read-only report over the HA doctor, drains, updates, each node's
 * edge (Caddy validate, reload, groups), certificate expiry and orders, backup freshness, disk
 * pressure and the overlay mesh. Every check is pass, warn or fail with its fix and the dashboard
 * page that fixes it. `yoal doctor` reads this; `ok` is false when anything fails.
 */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		core.fleetDoctor.report(principal); // permission first, before the arbiter probe writes
		await core.haDoctor.probeArbiter();
		return json(core.fleetDoctor.report(principal), 200, { 'cache-control': 'no-store' });
	});
