import type { RequestHandler } from './$types';
import { haApplyFlagsRequestSchema, type HaApplyFlagsRefusal, type HaApplyFlagsView } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { OWNER_ONLY_MESSAGE, configAvailability, configInFlight } from '#lib/server/platform-config.js';
import { canConfigure, queuePlatformConfig } from '#lib/server/platform-config-queue.js';
import { planHaFeatureChange } from '#lib/server/ha-turn-on.js';
import { startFlagsVerification } from '#lib/server/ha-verify.js';

const refuse = (status: number, code: HaApplyFlagsRefusal, message: string) => json({ error: code, message }, status);

/**
 * `POST { profile?, planes?, answers }` (D301): turn on (or off) the `YOAL_FEATURE_*` lines an
 * `ha init` plan still needs, as the dashboard's HA Turn on step does: the same planner
 * (`planHaFeatureChange`) and the same queued Platform → Environment → Switches `configure` request, so the root
 * helper writes `yoal.env`, restarts the control plane and reverts when it does not come back.
 * 202 with `HaApplyFlagsView`; the caller waits for `/readyz` and re-plans to see the new flags.
 *
 * Authorization is the dashboard's, not weaker: `platform:ha` for the plan, then the owner gate
 * every platform settings change takes (`canConfigure`: a platform admin under D129, in an org
 * they own). Refusals carry a stable `error` code (`HaApplyFlagsRefusal`). Unlike the dashboard,
 * which warns, this refuses on more than one control-plane host: the others keep their own
 * `yoal.env`, so `yoal ha init` prints the lines for them all instead. Not an MCP tool.
 */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, haApplyFlagsRequestSchema);
		core.haInit.plan(principal, input); // the plan's own permission (platform:ha) first
		if (!canConfigure(principal)) return refuse(403, 'not-owner', OWNER_ONLY_MESSAGE);
		const availability = configAvailability();
		if (availability !== 'ready')
			return refuse(
				409,
				'helper-unavailable',
				availability === 'not-enabled'
					? 'The settings helper is not enabled on this host yet. Run `sudo yoal-update-self check` on the server once.'
					: 'This control plane is not an installed release, so there is no settings helper to write yoal.env. Set the lines by hand.'
			);
		const controlHosts = (core.failover.status(principal).controlPlane ?? []).length;
		if (controlHosts > 1)
			return refuse(
				409,
				'multiple-control-hosts',
				`This install has ${controlHosts} control-plane hosts and each keeps its own yoal.env. Set the lines on every one by hand.`
			);
		if (configInFlight()) return refuse(409, 'in-flight', 'Another settings change is still being applied. Try again in a moment.');
		const change = await planHaFeatureChange(principal, input);
		if (!change.ok) return refuse(change.status, change.code, change.message);
		const outcome = queuePlatformConfig(
			principal,
			{ action: 'configure', section: 'system', set: change.set, unset: change.unset },
			change.message
		);
		if (!outcome.ok) return json({ error: outcome.status === 403 ? 'not-owner' : 'queue', message: outcome.message }, outcome.status);
		// The post-apply smoke test (D451); `GET /api/v1/ha/verify` reports it.
		startFlagsVerification(principal, change);
		const view: HaApplyFlagsView = {
			requestId: outcome.requestId ?? '',
			flags: change.flags,
			set: Object.keys(change.set),
			unset: change.unset,
			message: change.message
		};
		return json(view, 202, { 'cache-control': 'no-store' });
	});
