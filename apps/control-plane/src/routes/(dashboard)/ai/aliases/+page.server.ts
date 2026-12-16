import { fail } from '@sveltejs/kit';
import {
	aiAliasCreateSchema,
	aiAliasFallbackReasons,
	aiAliasUpdateSchema,
	type AiAliasFallbackReason
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { formString } from '../../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../../databases/_lib/forms.server.js';
import { attempt, routeChoices, safely } from '../_lib/area.server.js';
import { aliasTargetWarnings } from '../_lib/ai.js';
import type { Actions, PageServerLoad } from './$types';

/** Stable model names that fall back across servers, shared models and providers (docs/AI.md §7.4, AI14). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	if (!aiArea.can.read) return { aliases: [], choices: routeChoices(principal) };
	return {
		aliases: safely(() => core.ai.providers.listAliases(principal), []),
		choices: routeChoices(principal)
	};
};

function chain(data: FormData) {
	const routes = data.getAll('target').map((value) => String(value).trim());
	const weights = data.getAll('weight').map((value) => Number(value) || 1);
	return routes.flatMap((route, index) => (route ? [{ route, weight: weights[index] ?? 1 }] : []));
}

/**
 * Saving still succeeds; a target that runs a large model on CPU comes back as a warning toast
 * (D463).
 */
function cpuWarning(principal: App.Locals['principal'], routes: string[]): Record<string, string> {
	if (!principal) return {};
	const warnings = aliasTargetWarnings(routeChoices(principal), routes);
	return warnings.length > 0 ? { warning: warnings.join(' ') } : {};
}

function fallbackOn(data: FormData): AiAliasFallbackReason[] {
	const picked = new Set(data.getAll('fallbackOn').map(String));
	return aiAliasFallbackReasons.filter((reason) => picked.has(reason));
}

function parseCache(data: FormData) {
	const enabled = formString(data, 'cacheEnabled') === 'true';
	const ttlSeconds = optionalNumber(formString(data, 'cacheTtlSeconds'));
	return {
		enabled,
		...(ttlSeconds !== undefined ? { ttlSeconds } : {})
	};
}

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const data = await request.formData();
		const timeoutSeconds = optionalNumber(formString(data, 'timeoutSeconds'));
		const input = {
			name: formString(data, 'name'),
			targets: chain(data),
			fallbackOn: fallbackOn(data),
			timeoutMs: timeoutSeconds ? Math.round(timeoutSeconds * 1000) : null,
			cache: parseCache(data)
		};
		const parsed = aiAliasCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the name, targets and cache settings.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const alias = core.ai.providers.createAlias(locals.principal!, input);
			return {
				success: `Created the alias ${alias.name}. Apps can call it as model “${alias.name}”.`,
				...cpuWarning(
					locals.principal,
					input.targets.map((target) => target.route)
				)
			};
		});
	},

	update: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const timeoutSeconds = optionalNumber(formString(data, 'timeoutSeconds'));
		const input = {
			targets: chain(data),
			fallbackOn: fallbackOn(data),
			timeoutMs: timeoutSeconds ? Math.round(timeoutSeconds * 1000) : null,
			cache: parseCache(data)
		};
		const parsed = aiAliasUpdateSchema.safeParse(input);
		if (!parsed.success || input.targets.length === 0) {
			return fail(400, {
				message:
					input.targets.length === 0
						? 'An alias needs at least one target.'
						: 'Check the targets and cache settings.',
				fieldErrors: parsed.success
					? { targets: 'Add a target.' }
					: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const alias = core.ai.providers.updateAlias(locals.principal!, id, input);
			return {
				success: `Saved ${alias.name}.`,
				...cpuWarning(
					locals.principal,
					input.targets.map((target) => target.route)
				)
			};
		});
	},

	delete: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const name = formString(data, 'name');
		return attempt(() => {
			core.ai.providers.deleteAlias(locals.principal!, id);
			return `Deleted the alias ${name || id}.`;
		});
	}
};
