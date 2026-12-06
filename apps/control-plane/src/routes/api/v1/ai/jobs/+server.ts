import type { RequestHandler } from './$types';
import { aiJobCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Async AI batch jobs (`/v1/jobs`, `aij_`, docs/AI.md AI23, Phase N4). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		return { jobs: core.ai.products.listJobs(principal) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, aiJobCreateSchema);
		return json({ job: core.ai.products.createJob(principal, input) }, 201);
	});
