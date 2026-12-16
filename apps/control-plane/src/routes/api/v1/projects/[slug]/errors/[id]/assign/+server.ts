import type { RequestHandler } from './$types.js';
import { appErrorAssignSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Assign an issue to an org member (`{ assigneeId }`), or clear it with null (D434). */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		const input = await readJson(event.request, appErrorAssignSchema);
		return { issue: core.appErrors.assign(principal, project, event.params.id, input) };
	});
