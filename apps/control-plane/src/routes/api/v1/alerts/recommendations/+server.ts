import type { RequestHandler } from './$types';
import * as z from 'zod';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

const answerSchema = z.object({
	project: z.string().min(1).max(100),
	action: z.enum(['enable', 'dismiss'])
});

/** Projects offered the recommended alerts (D421); `?project=` narrows to one. */
export const GET: RequestHandler = (event) =>
	route(() => ({
		recommendations: core.alerts.recommendations(
			requirePrincipal(event),
			event.url.searchParams.get('project') ?? undefined
		)
	}));

/** `{ project, action: 'enable' }` creates the three rules; `dismiss` hides the offer for good. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, answerSchema);
		if (input.action === 'dismiss') {
			core.alerts.dismissRecommendation(principal, input.project);
			return { ok: true };
		}
		return json({ rules: core.alerts.enableRecommended(principal, input.project) }, 201);
	});
