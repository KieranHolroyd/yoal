import { fail } from '@sveltejs/kit';
import { aiKeyCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formString, toFormFailure } from '../../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../../databases/_lib/forms.server.js';
import { attempt, listField, routeChoices, safely } from '../_lib/area.server.js';
import type { Actions, PageServerLoad } from './$types';

const DAY_MS = 86_400_000;

/** Gateway keys (`yoal_ai_`): which models each may call and how much (docs/AI.md §7). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	if (!aiArea.can.read) return { keys: [], choices: routeChoices(principal), gatewayCount: 1 };
	return {
		keys: safely(() => core.ai.gateway.listKeys(principal), []),
		choices: routeChoices(principal),
		// Live ingress gateways: RPM/TPM are shared across them, concurrency is split (D460).
		gatewayCount: safely(() => core.ai.gateway.liveGatewayCount(), 1)
	};
};

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const data = await request.formData();
		const name = formString(data, 'name');
		const scope = formString(data, 'scope');
		const picked = data.getAll('models').map(String).filter(Boolean);
		const models = scope === 'some' ? picked : ['*'];
		if (scope === 'some' && models.length === 0) {
			return fail(400, {
				message: 'Pick at least one model, or allow all models.',
				fieldErrors: { models: 'Pick at least one model.' }
			});
		}
		const rpm = optionalNumber(formString(data, 'rpm'));
		const tpm = optionalNumber(formString(data, 'tpm'));
		const dailyTokenBudget = optionalNumber(formString(data, 'dailyTokenBudget'));
		const expiresDays = optionalNumber(formString(data, 'expiresDays'));
		const input = {
			name,
			models,
			limits: {
				...(rpm ? { rpm } : {}),
				...(tpm ? { tpm } : {}),
				...(dailyTokenBudget ? { dailyTokenBudget } : {})
			},
			allowedCidrs: listField(formString(data, 'allowedCidrs')),
			expiresAt: expiresDays ? Date.now() + expiresDays * DAY_MS : null
		};
		const parsed = aiKeyCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		try {
			const minted = core.ai.gateway.createKey(locals.principal!, input);
			return {
				success: `Created the key “${name}”.`,
				createdKey: minted.key,
				createdKeyName: name
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	revoke: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const name = formString(data, 'name');
		return attempt(() => {
			core.ai.gateway.revokeKey(locals.principal!, id);
			return `Revoked “${name || id}”. Calls with it now get 401.`;
		});
	}
};
