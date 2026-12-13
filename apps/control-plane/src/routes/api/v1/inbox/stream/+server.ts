import type { RequestHandler } from './$types';
import type { InboxBusMessage } from '@yoal/core';
import type { NoticeView } from '@yoal/contracts';
import { core } from '#lib/server/core.js';

const HEARTBEAT_MS = 15_000;
const NOTICE_REFRESH_MS = 60_000;
/** Activity progress can change per item; coalesce bursts into one event per activity. */
const COALESCE_MS = 250;

/**
 * The notification centre's live stream (docs/NOTIFICATIONS.md §6). One connection per open
 * dashboard tab. Events: `snapshot` (on connect, the full InboxSnapshot), `activity`,
 * `notification`, `receipts` (read state changed in another tab), `notices`. Every bus event is
 * re-checked against this reader before anything is sent, so a stream never leaks another org's
 * work. A reconnect starts again from a fresh snapshot.
 */
export const GET: RequestHandler = async ({ locals, request }) => {
	const principal = locals.principal;
	if (!principal) return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
	const inbox = core.inbox;
	const encoder = new TextEncoder();

	const stream = new ReadableStream<Uint8Array>({
		async start(controller) {
			let closed = false;
			const write = (chunk: string) => {
				if (closed) return;
				try {
					controller.enqueue(encoder.encode(chunk));
				} catch {
					closed = true;
				}
			};
			const send = (event: string, data: unknown) =>
				write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
			write('retry: 3000\n\n');

			let noticesJson = '';
			const sendNotices = async (force = false) => {
				let notices: NoticeView[];
				try {
					notices = await inbox.notices.forPrincipal(principal);
				} catch {
					return;
				}
				const next = JSON.stringify(notices);
				if (!force && next === noticesJson) return;
				noticesJson = next;
				send('notices', { type: 'notices', notices });
			};

			const pendingActivities = new Map<string, ReturnType<typeof setTimeout>>();
			const flushActivity = (id: string) => {
				pendingActivities.delete(id);
				try {
					send('activity', { type: 'activity', activity: inbox.activities.get(principal, id) });
				} catch {
					// Deleted or no longer visible.
				}
			};

			const onEvent = (event: InboxBusMessage) => {
				try {
					if (event.kind === 'activity') {
						const row = inbox.activities.peek(event.activityId);
						if (!row || !inbox.activities.canRead(principal, row)) return;
						if (!pendingActivities.has(event.activityId))
							pendingActivities.set(
								event.activityId,
								setTimeout(() => flushActivity(event.activityId), COALESCE_MS)
							);
					} else if (event.kind === 'notification') {
						const notification = inbox.notifications.get(principal, event.notificationId);
						if (!notification) return;
						send('notification', {
							type: 'notification',
							notification,
							unread: inbox.notifications.unreadCount(principal)
						});
					} else if (event.kind === 'receipts') {
						if (event.userId !== principal.userId) return;
						send('receipts', {
							type: 'receipts',
							ids: event.ids,
							state: event.state,
							unread: inbox.notifications.unreadCount(principal)
						});
					} else if (event.kind === 'notices') {
						if (event.orgId && event.orgId !== principal.orgId) return;
						void sendNotices();
					}
				} catch (error) {
					console.error('[inbox] stream event failed:', (error as Error).message);
				}
			};

			const unsubscribe = inbox.bus.subscribe(onEvent);
			const heartbeat = setInterval(() => write(': ping\n\n'), HEARTBEAT_MS);
			const noticeTimer = setInterval(() => void sendNotices(), NOTICE_REFRESH_MS);
			const stop = () => {
				if (closed) return;
				closed = true;
				unsubscribe();
				clearInterval(heartbeat);
				clearInterval(noticeTimer);
				for (const timer of pendingActivities.values()) clearTimeout(timer);
				pendingActivities.clear();
				try {
					controller.close();
				} catch {
					// Already cancelled by the client.
				}
			};
			request.signal.addEventListener('abort', stop, { once: true });

			try {
				const snapshot = await inbox.snapshot(principal);
				noticesJson = JSON.stringify(snapshot.notices);
				send('snapshot', snapshot);
			} catch (error) {
				send('server-error', {
					message: error instanceof Error ? error.message : 'The inbox could not load.'
				});
				stop();
			}
		}
	});

	return new Response(stream, {
		headers: {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-cache, no-transform',
			connection: 'keep-alive',
			'x-accel-buffering': 'no'
		}
	});
};
