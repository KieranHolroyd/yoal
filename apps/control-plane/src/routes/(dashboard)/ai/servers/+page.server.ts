import { fail } from '@sveltejs/kit';
import { aiServerCreateSchema, aiSharedServerCreateSchema } from '@yoal/contracts';
import { hardwareExpectation } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { formString } from '../../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../../databases/_lib/forms.server.js';
import { attempt, modelFacts, safely } from '../_lib/area.server.js';
import type { Actions, PageServerLoad } from './$types';

/** Dedicated model servers and the platform's shared models (docs/AI.md §6). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	const read = aiArea.can.read;
	const models = read ? safely(() => core.ai.listModels(principal), []) : [];
	return {
		servers: read ? safely(() => core.ai.listServers(principal), []) : [],
		shared: read ? safely(() => core.ai.gateway.listSharedModels(principal), []) : [],
		models: models
			.filter((model) => model.status === 'ready')
			.map((model) => ({
				name: model.name,
				scope: model.scope,
				tasks: model.tasks,
				engine: model.engine,
				bytes: model.bytes,
				minMemoryMb: model.profile.minMemoryMb,
				recommendedMemoryMb: model.profile.recommendedMemoryMb ?? null,
				// The form starts CPU servers only; GPU servers come with N6 (D463).
				hardware: hardwareExpectation(modelFacts(model), { kind: 'cpu' })
			})),
		projects: aiArea.can.attachProjects
			? safely(() => core.projects.list(principal).map((p) => ({ slug: p.slug, name: p.name })), [])
			: []
	};
};

function idleFrom(data: FormData) {
	const mode = formString(data, 'idleMode');
	return { mode: mode === 'always' ? ('always' as const) : ('stop' as const) };
}

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const data = await request.formData();
		const project = formString(data, 'project');
		const envPrefix = formString(data, 'envPrefix').toUpperCase();
		const input = {
			name: formString(data, 'name'),
			model: formString(data, 'model'),
			memoryMb: optionalNumber(formString(data, 'memoryMb')),
			cpus: optionalNumber(formString(data, 'cpus')),
			idle: idleFrom(data),
			project: project || undefined,
			envPrefix: project && envPrefix ? envPrefix : undefined
		};
		const parsed = aiServerCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const server = core.ai.createServer(locals.principal!, input);
			return `Starting “${server.name}”. Its node fetches the weights first; the status shows progress.`;
		});
	},

	createShared: async ({ request, locals }) => {
		const data = await request.formData();
		const input = {
			name: formString(data, 'name'),
			model: formString(data, 'model'),
			memoryMb: optionalNumber(formString(data, 'memoryMb')),
			cpus: optionalNumber(formString(data, 'cpus')),
			idle: idleFrom(data)
		};
		const parsed = aiSharedServerCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			core.ai.createSharedServer(locals.principal!, input);
			return `Shared model “yoal/${input.name}” is starting.`;
		});
	},

	restart: async ({ request, locals }) => {
		const name = formString(await request.formData(), 'name');
		return attempt(() => {
			core.ai.restartServer(locals.principal!, name);
			return `Restarting “${name}”.`;
		});
	},

	delete: async ({ request, locals }) => {
		const name = formString(await request.formData(), 'name');
		return attempt(() => {
			core.ai.deleteServer(locals.principal!, name);
			return `“${name}” is being removed.`;
		});
	},

	toggleShared: async ({ request, locals }) => {
		const data = await request.formData();
		const serverId = formString(data, 'serverId');
		const enabled = formString(data, 'enabled') === '1';
		return attempt(() => {
			core.ai.gateway.setSharedOrgEnabled(locals.principal!, { serverId, enabled });
			return enabled
				? 'Shared model turned on for this organisation.'
				: 'Shared model turned off for this organisation.';
		});
	}
};
