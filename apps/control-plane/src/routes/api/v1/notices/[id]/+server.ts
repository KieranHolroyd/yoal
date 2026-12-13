import type { RequestHandler } from './$types';
import * as z from 'zod';
import { noticeIds } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { ConflictError, NotFoundError } from '@yoal/core';

const dismissSchema = z.object({ version: z.string().min(1).max(120) });

function noticeId(id: string): (typeof noticeIds)[number] {
	if (!(noticeIds as readonly string[]).includes(id)) throw new NotFoundError('Notice');
	return id as (typeof noticeIds)[number];
}

/** Hide a dismissible notice until its condition changes (its `version`). */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const id = noticeId(event.params.id);
		const { version } = await readJson(event.request, dismissSchema);
		const notice = (await core.inbox.notices.forPrincipal(principal)).find(
			(item) => item.id === id
		);
		if (notice && !notice.dismissible)
			throw new ConflictError('This notice cannot be dismissed; resolve it instead.');
		core.inbox.notices.dismiss(principal, id, version);
		return json({ ok: true });
	});

/** Show a dismissed notice again. */
export const DELETE: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		core.inbox.notices.restore(principal, noticeId(event.params.id));
		return json({ ok: true });
	});
