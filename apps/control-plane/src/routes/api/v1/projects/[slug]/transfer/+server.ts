import { projectTransferSchema } from '@yoal/contracts';
import type { RequestHandler } from './$types';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { core } from '#lib/server/core.js';

/**
 * Move a project to another organisation the caller belongs to (docs/ORGANISATIONS.md O12).
 * `dryRun: true` returns the plan: what moves with it, what is cleared and what blocks it.
 * Needs a dashboard session, `project:delete` here and `project:create` in the target.
 */
export const POST: RequestHandler = (event) =>
	route(async () =>
		core.projectTransfers.transfer(
			requirePrincipal(event),
			event.params.slug,
			await readJson(event.request, projectTransferSchema)
		)
	);
