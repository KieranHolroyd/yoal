import type { RequestHandler } from './$types';
import { registryRepositoryRetentionUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Registry retention (D395, D396, docs/REGISTRY.md §6.1).
 * `GET ?repository=<org>/<name>`: dry run, what a prune would delete there now and why each tag stays.
 * `PUT { repository, retention }`: set a repository's override; `retention: null` removes it.
 */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const repository = event.url.searchParams.get('repository');
		if (!repository) return json({ error: 'repository_required' }, 400);
		return { preview: await core.registry.retentionPreview(requirePrincipal(event), repository) };
	});

export const PUT: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, registryRepositoryRetentionUpdateSchema);
		return { repository: core.registry.setRepositoryRetention(principal, input.repository, input.retention) };
	});
