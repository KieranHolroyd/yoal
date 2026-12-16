import type { RequestHandler } from './$types';
import { notificationMarkSchema, notificationSnoozeSchema } from '@yoal/contracts';
import { NotFoundError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { json, readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

const STATES = {
	read: 'read',
	unread: 'unread',
	archive: 'archived',
	unarchive: 'unarchived'
} as const;

/**
 * Receipts (docs/NOTIFICATIONS.md §3.3): `POST /notifications/{read|unread|archive|unarchive}` with
 * `{ ids }` or `{ all: true }`, and `POST /notifications/snooze` with `{ ids, until }`.
 */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const action = event.params.action;
		if (action === 'snooze') {
			const body = await readJson(event.request, notificationSnoozeSchema);
			return json(core.inbox.notifications.snooze(principal, body.ids, body.until));
		}
		if (!Object.hasOwn(STATES, action)) throw new NotFoundError('Notification action');
		const state = STATES[action as keyof typeof STATES];
		const body = await readJson(event.request, notificationMarkSchema);
		return json(core.inbox.notifications.mark(principal, 'all' in body ? 'all' : body.ids, state));
	});
