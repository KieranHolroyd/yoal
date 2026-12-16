import type { RequestHandler } from './$types';
import { previewSettingsUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** "Preview pull requests" for a project (D400): read with `project:read`, change with `project:update`. */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		return core.previews.settings(principal, project);
	});

export const PATCH: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		const input = await readJson(event.request, previewSettingsUpdateSchema);
		return core.previews.updateSettings(principal, project, input);
	});

export const PUT = PATCH;
