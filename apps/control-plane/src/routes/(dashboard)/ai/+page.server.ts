import { fail } from '@sveltejs/kit';
import {
	aiServerCreateSchema,
	hasPermission,
	type AiCatalogueEntryView,
	type AiModelView,
	type AiServerView
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { failStatus, formString, toFormFailure } from '../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../databases/_lib/forms.server.js';
import type { Actions, PageServerLoad } from './$types';

/** AI models, catalogue and model servers (docs/AI.md N1). */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const tab = url.searchParams.get('tab') === 'models' ? ('models' as const) : ('servers' as const);

	let catalogue: AiCatalogueEntryView[] = [];
	let models: AiModelView[] = [];
	let servers: AiServerView[] = [];
	let denied = false;

	try {
		catalogue = core.ai.listCatalogue(principal);
		models = core.ai.listModels(principal);
		servers = core.ai.listServers(principal);
	} catch {
		denied = true;
	}

	let projects: Array<{ slug: string; name: string }> = [];
	if (hasPermission(principal, 'project:update')) {
		try {
			projects = core.projects
				.list(principal)
				.map((p) => ({ slug: p.slug, name: p.name }));
		} catch {}
	}

	return {
		tab,
		denied,
		enabled: features.AI,
		catalogue,
		models,
		servers,
		projects,
		canManageCatalogue: core.ctx.platformIam.allows(principal, 'platform:ai'),
		canCreateServer: hasPermission(principal, 'aiServer:create'),
		canUpdateServer: hasPermission(principal, 'aiServer:update'),
		canDeleteServer: hasPermission(principal, 'aiServer:delete')
	};
};

export const actions: Actions = {
	enableModel: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		const conditions = data.getAll('condition').map((v) => String(v));
		try {
			core.ai.enableCatalogueEntry(principal, id, { acceptedConditions: conditions });
			return { ok: true, message: `Enabled model "${id}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const model = formString(data, 'model');
		const project = formString(data, 'project');
		const envPrefix = formString(data, 'envPrefix').toUpperCase();
		const memoryMb = optionalNumber(formString(data, 'memoryMb'));
		const cpus = optionalNumber(formString(data, 'cpus'));

		const input = {
			name,
			model,
			memoryMb,
			cpus,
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

		try {
			core.ai.createServer(principal, input);
			return { ok: true, message: `Created AI server "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	restartServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		try {
			core.ai.restartServer(principal, name);
			return { ok: true, message: `Restarting "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	deleteServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		try {
			core.ai.deleteServer(principal, name);
			return { ok: true, message: `Deleted "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	attachServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const server = formString(data, 'server');
		const projectSlug = formString(data, 'project');
		const envPrefix = formString(data, 'envPrefix').toUpperCase();
		try {
			const project = core.projects.requireRow(principal, projectSlug);
			const result = core.ai.attach(principal, project, {
				server,
				envPrefix: envPrefix || undefined
			});
			return { ok: true, message: result.warning ?? `Attached "${server}" to "${projectSlug}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	}
};
