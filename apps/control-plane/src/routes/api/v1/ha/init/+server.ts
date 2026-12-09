import type { RequestHandler } from './$types';
import {
	haInitAnswersSchema,
	haInitRequestSchema,
	haPlanesUpdateSchema,
	haProfiles,
	type HaProfile,
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { CoreError } from '@yoal/core';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Three-plane `yoal ha init` (HA-PLAN H27, §8, W14; HA-PLANES H29–H35).
 *
 * `GET ?profile=&workloads=&agent=&controlPlane=&steering=&certificates=&standbyRegion=` returns
 * the plan (`HaInitPlanView`). `POST { profile?, planes?, answers, apply }` plans without `apply`;
 * with `apply: true` it makes the one audited cluster-config change (`HaInitApplyView`), or
 * answers 409 with the blockers. Flags are never written here.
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
		const answers = haInitAnswersSchema.safeParse(
			Object.fromEntries(['steering', 'certificates', 'standbyRegion'].flatMap((key) => (params.get(key) ? [[key, params.get(key)]] : []))),
		);
		if (!answers.success) throw new CoreError('validation', 'Invalid ha init answers.', 422);
		const request = {
			...(hasPlanes ? { planes: parsedPlanes.data } : { profile: (profile as HaProfile | null) ?? 'ha' }),
			answers: answers.data,
		};
		core.haInit.plan(principal, request); // permission first, before the probe writes
		await core.haDoctor.probeArbiter();
		return json(core.haInit.plan(principal, request), 200, { 'cache-control': 'no-store' });
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, haInitRequestSchema);
		if (input.apply) return json(await core.haInit.apply(principal, input), 200, { 'cache-control': 'no-store' });
		core.haInit.plan(principal, input);
		await core.haDoctor.probeArbiter();
		return json(core.haInit.plan(principal, input), 200, { 'cache-control': 'no-store' });
	});
