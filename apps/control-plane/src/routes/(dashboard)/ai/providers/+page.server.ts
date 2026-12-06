import { fail } from '@sveltejs/kit';
import { aiProviderCreateSchema, aiProviderUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { formString } from '../../_lib/errors.js';
import { fieldErrorsFrom } from '../../databases/_lib/forms.server.js';
import { attempt, listField, safely } from '../_lib/area.server.js';
import type { Actions, PageServerLoad } from './$types';

/** Bring-your-own-key provider connections the gateway forwards to (docs/AI.md §7.3, AI30). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const { aiArea } = await parent();
	if (!aiArea.can.read) return { providers: [] };
	return { providers: safely(() => core.ai.providers.listProviders(locals.principal!), []) };
};

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const data = await request.formData();
		const input = {
			name: formString(data, 'name'),
			kind:
				formString(data, 'kind') === 'anthropic'
					? ('anthropic' as const)
					: ('openai-compatible' as const),
			baseUrl: formString(data, 'baseUrl') || undefined,
			apiKey: formString(data, 'apiKey'),
			models: listField(formString(data, 'models'))
		};
		const parsed = aiProviderCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const provider = core.ai.providers.createProvider(locals.principal!, input);
			return `Connected ${provider.name}. Call its models as ${provider.name}/<model>.`;
		});
	},

	update: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const input = {
			baseUrl: formString(data, 'baseUrl') || undefined,
			apiKey: formString(data, 'apiKey') || undefined,
			models: listField(formString(data, 'models'))
		};
		const parsed = aiProviderUpdateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const provider = core.ai.providers.updateProvider(locals.principal!, id, input);
			return input.apiKey
				? `Saved ${provider.name} and replaced its API key.`
				: `Saved ${provider.name}.`;
		});
	},

	setEnabled: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const enabled = formString(data, 'enabled') === '1';
		return attempt(() => {
			const provider = core.ai.providers.updateProvider(locals.principal!, id, { enabled });
			return enabled
				? `${provider.name} is on.`
				: `${provider.name} is off. Calls to it get model_not_found.`;
		});
	},

	delete: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const name = formString(data, 'name');
		return attempt(() => {
			core.ai.providers.deleteProvider(locals.principal!, id);
			return `Removed ${name || 'the provider'} and its stored key.`;
		});
	}
};
