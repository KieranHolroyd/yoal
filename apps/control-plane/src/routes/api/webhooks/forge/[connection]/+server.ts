import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { json, route } from '#lib/server/api.js';
import { GIT_WEBHOOK_MAX_BYTES, readBoundedText } from '#lib/server/bounded-body.js';

/**
 * A GitLab, Gitea or Forgejo connection's webhook (docs/FORGES.md §3, D174): every hook Yoal
 * creates on that forge points here. Authenticated by the connection's secret (GitLab's
 * `X-Gitlab-Token`, Gitea/Forgejo's HMAC signature) over the raw body, never a cookie
 * (`/api/webhooks/` is CSRF-exempt).
 */
export const POST: RequestHandler = async (event) =>
	route(async () => {
		const rawBody = await readBoundedText(event.request, GIT_WEBHOOK_MAX_BYTES);
		if (rawBody === null) return json({ error: 'payload_too_large' }, 413);
		const result = await core.forges.handleWebhook(event.params.connection, rawBody, event.request.headers);
		return json({ ok: true, ...result }, 202);
	});
