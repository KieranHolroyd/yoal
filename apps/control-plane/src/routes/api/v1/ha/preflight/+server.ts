import type { RequestHandler } from './$types';
import {
	haInitAnswersSchema,
	haPlanesUpdateSchema,
	haProfiles,
	resolveHaInitTarget,
	type HaProfile,
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { CoreError } from '@yoal/core';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * `yoal ha preflight` (HA-PLAN H27, W14; HA-PLANES H34): every check (`HaPreflightReport`)
 * against `?profile=` or `?workloads=&agent=&controlPlane=` (default: the install's own planes),
 * assuming the `ha init` answers in `?steering=` and `?certificates=`. Runs the arbiter's
 * conditional-write probe first (cached for a minute). Reads only.
 */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const params = event.url.searchParams;
		const profile = params.get('profile');
		if (profile !== null && !haProfiles.includes(profile as HaProfile))
			throw new CoreError('validation', `Unknown HA profile "${profile}".`, 422);
		const rawPlanes = Object.fromEntries(
			(['workloads', 'agent', 'controlPlane'] as const).flatMap((key) => {
				const value = params.get(key) ?? (key === 'controlPlane' ? params.get('control-plane') : null);
				return value ? [[key, value]] : [];
			}),
		);
		const parsedPlanes = haPlanesUpdateSchema.safeParse(rawPlanes);
		if (!parsedPlanes.success) throw new CoreError('validation', 'Invalid HA plane modes.', 422);
		const hasPlanes = Object.keys(parsedPlanes.data).length > 0;
		const answers = haInitAnswersSchema.safeParse({
			...(params.get('steering') ? { steering: params.get('steering') } : {}),
			...(params.get('certificates') ? { certificates: params.get('certificates') } : {}),
		});
		if (!answers.success) throw new CoreError('validation', 'Unknown steering driver or certificate source.', 422);
		const targetPlanes = hasPlanes
			? resolveHaInitTarget({ planes: parsedPlanes.data }, core.cluster.get().ha.planes).planes
			: undefined;
		core.haDoctor.preflight(principal, (profile as HaProfile | null) ?? undefined, {
			...(targetPlanes ? { planes: targetPlanes } : {}),
		}); // permission first, before the probe writes
		await core.haDoctor.probeArbiter();
		return json(
			core.haDoctor.preflight(principal, (profile as HaProfile | null) ?? undefined, {
				answers: answers.data,
				...(targetPlanes ? { planes: targetPlanes } : {}),
			}),
			200,
			{ 'cache-control': 'no-store' },
		);
	});
