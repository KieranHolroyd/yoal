import { hardwareExpectation } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { formString } from '../../_lib/errors.js';
import { attempt, modelFacts, safely } from '../_lib/area.server.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * The platform catalogue and this organisation's own models (docs/AI.md §5), each with where it
 * runs and roughly how fast (D463).
 */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	if (!aiArea.can.read) return { catalogue: [], orgModels: [] };
	return {
		catalogue: safely(() => core.ai.listCatalogue(principal), []).map((entry) => ({
			...entry,
			hardware: hardwareExpectation(entry)
		})),
		orgModels: safely(() => core.ai.listModels(principal), [])
			.filter((model) => model.scope === 'org')
			.map((model) => ({ ...model, hardware: hardwareExpectation(modelFacts(model)) }))
	};
};

export const actions: Actions = {
	enable: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const conditions = data.getAll('condition').map(String);
		return attempt(() => {
			const model = core.ai.enableCatalogueEntry(locals.principal!, id, {
				acceptedConditions: conditions
			});
			return `“${model.name}” is enabled. Organisations can now start servers from it.`;
		});
	},

	deleteModel: async ({ request, locals }) => {
		const name = formString(await request.formData(), 'name');
		return attempt(() => {
			core.ai.deleteOrgModel(locals.principal!, name);
			return `Removed the model “${name}”.`;
		});
	}
};
