import { error, fail, redirect } from '@sveltejs/kit';
import { aiServerAttachSchema, hasPermission } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { formString } from '../../../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../../../databases/_lib/forms.server.js';
import { attempt, safely } from '../../_lib/area.server.js';
import type { Actions, PageServerLoad } from './$types';

/** One model server: how to call it, who can reach it directly, and its settings (docs/AI.md §6, §8). */
export const load: PageServerLoad = async ({ locals, params, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	if (!aiArea.enabled || !aiArea.can.read) error(404, 'AI server not found');
	let server;
	try {
		server = core.ai.getServer(principal, params.name);
	} catch {
		error(404, `AI server “${params.name}” not found`);
	}
	const attached = new Set(server.attachments.map((item) => item.projectSlug));
	return {
		server,
		canReadLogs: hasPermission(principal, 'logs:read'),
		projects: aiArea.can.attachProjects
			? safely(() => core.projects.list(principal), [])
					.filter((project) => !attached.has(project.slug))
					.map((project) => ({ slug: project.slug, name: project.name }))
			: []
	};
};

export const actions: Actions = {
	restart: async ({ locals, params }) =>
		attempt(() => {
			core.ai.restartServer(locals.principal!, params.name);
			return `Restarting “${params.name}”.`;
		}),

	delete: async ({ locals, params }) => {
		const result = attempt(() => {
			core.ai.deleteServer(locals.principal!, params.name);
			return `“${params.name}” is being removed.`;
		});
		if ('success' in result) redirect(303, '/ai/servers');
		return result;
	},

	expose: async ({ request, locals, params }) => {
		const makePublic = formString(await request.formData(), 'public') === '1';
		return attempt(() => {
			const updated = core.ai.setServerPublicDirect(locals.principal!, params.name, {
				public: makePublic
			});
			return makePublic
				? `Public URL on: https://${updated.direct.host}`
				: 'Public URL off. Only attached projects can reach the engine directly.';
		});
	},

	update: async ({ request, locals, params }) => {
		const data = await request.formData();
		const mode = formString(data, 'idleMode');
		const afterMinutes = optionalNumber(formString(data, 'idleMinutes'));
		const memoryMb = optionalNumber(formString(data, 'memoryMb'));
		const cpus = optionalNumber(formString(data, 'cpus'));
		const maxConcurrency = optionalNumber(formString(data, 'maxConcurrency'));
		// Only send what the form set: the service spreads `idle`/`limits` over the stored values.
		const input = {
			...(memoryMb ? { memoryMb } : {}),
			...(cpus ? { cpus } : {}),
			idle: {
				mode: mode === 'always' ? ('always' as const) : ('stop' as const),
				...(afterMinutes ? { afterSeconds: Math.round(afterMinutes * 60) } : {})
			},
			...(maxConcurrency ? { limits: { maxConcurrency } } : {})
		};
		return attempt(() => {
			core.ai.updateServer(locals.principal!, params.name, input);
			return 'Settings saved. Resource changes restart the server.';
		});
	},

	attach: async ({ request, locals, params }) => {
		const data = await request.formData();
		const slug = formString(data, 'project');
		const envPrefix = formString(data, 'envPrefix').toUpperCase() || undefined;
		const input = { server: params.name, envPrefix };
		const parsed = aiServerAttachSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the variable prefix.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const project = core.projects.requireRow(locals.principal!, slug);
			const { warning } = core.ai.attach(locals.principal!, project, input);
			return warning
				? `Attached to ${slug}. ${warning}`
				: `Attached to ${slug}. It picks up the variables on its next deploy.`;
		});
	},

	detach: async ({ request, locals, params }) => {
		const slug = formString(await request.formData(), 'project');
		return attempt(() => {
			const project = core.projects.requireRow(locals.principal!, slug);
			core.ai.detach(locals.principal!, project, params.name);
			return `Detached from ${slug}.`;
		});
	}
};
