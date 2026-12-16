import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { GIT_WEBHOOK_MAX_BYTES, readBoundedText } from '#lib/server/bounded-body.js';

/**
 * A pipeline repository's hand-made webhook (docs/PIPELINES.md §4.1, D174): GitHub, Gitea and
 * Forgejo `push` / `pull_request` (signed with the repository's secret) and GitLab push and merge
 * request hooks (`X-Gitlab-Token`). Never a cookie.
 */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const rawBody = await readBoundedText(event.request, GIT_WEBHOOK_MAX_BYTES);
		if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
		const result = await core.pipelines.handleWebhook(event.params.repository, rawBody, event.request.headers);
		return json({ ok: true, ...result }, 202);
	});
