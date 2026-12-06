import type { RequestHandler } from './$types';
import { aiProjectGatewayAttachSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Attach/detach the AI gateway to a project (`YOAL_AI_URL`, `YOAL_AI_KEY`, optional `OPENAI_*`). */

export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		return { attachment: core.ai.gateway.getProjectAttachment(principal, project) };
	});

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		const text = await event.request.text();
		const input = text.trim()
			? aiProjectGatewayAttachSchema.parse(JSON.parse(text))
			: { injectOpenaiEnv: true, models: ['*'] };
		return json({ attachment: core.ai.gateway.attachProject(principal, project, input) }, 201);
	});

export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		core.ai.gateway.detachProject(principal, project);
		return { ok: true };
	});
