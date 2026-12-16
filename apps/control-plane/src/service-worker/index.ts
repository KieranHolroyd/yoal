/**
 * The dashboard's service worker: it makes the dashboard installable as an app and shows Web Push
 * alerts (D108). It caches nothing the dashboard is built from, so the dashboard is never served
 * stale after an update.
 *
 * Its one cached file is a static offline page (D367). The `fetch` handler answers only page
 * navigations, always goes to the network first, and uses that page only when the network fails:
 * every other request (scripts, data, API calls, uploads) gets no `respondWith` and goes to the
 * network exactly as if there were no service worker. A navigation the server answers, an error
 * page included, is passed through untouched.
 *
 * Payload (packages/core/src/web-push.ts `PushPayload`): { title, body, tag?, url?, severity?, timestamp? }.
 */
import { self } from '$app/service-worker';

interface Payload {
	title?: string;
	body?: string;
	tag?: string;
	url?: string;
	severity?: 'info' | 'warning' | 'critical';
	timestamp?: number;
}

/** Bump to drop the old copy when `static/offline.html` changes. */
const OFFLINE_CACHE = 'yoal-offline-1';
const OFFLINE_PAGE = '/offline.html';

self.addEventListener('install', (event) => {
	event.waitUntil(
		(async () => {
			const cache = await self.caches.open(OFFLINE_CACHE);
			// Straight from the server, not the HTTP cache: an older copy may be sitting there.
			await cache.add(new Request(OFFLINE_PAGE, { cache: 'reload' }));
			await self.skipWaiting();
		})()
	);
});

self.addEventListener('activate', (event) => {
	event.waitUntil(
		(async () => {
			for (const name of await self.caches.keys())
				if (name.startsWith('yoal-offline-') && name !== OFFLINE_CACHE)
					await self.caches.delete(name);
			// The handler below would otherwise hold every navigation until the worker has started.
			await self.registration.navigationPreload?.enable().catch(() => undefined);
			await self.clients.claim();
		})()
	);
});

self.addEventListener('fetch', (event) => {
	// Everything but a page navigation is left to the browser: no `respondWith`, no cache.
	if (event.request.mode !== 'navigate' || event.request.method !== 'GET') return;
	event.respondWith(
		(async () => {
			try {
				const preloaded = (await event.preloadResponse) as Response | undefined;
				return preloaded ?? (await fetch(event.request));
			} catch {
				// The network failed (offline, DNS, connection refused), not the server: an HTTP error
				// is a response and is returned above.
				const offline = await self.caches.match(OFFLINE_PAGE, { cacheName: OFFLINE_CACHE });
				return offline ?? Response.error();
			}
		})()
	);
});

self.addEventListener('push', (event) => {
	let payload: Payload;
	try {
		payload = (event.data?.json() ?? {}) as Payload;
	} catch {
		payload = { body: event.data?.text() ?? '' };
	}
	// Same-origin paths only: a payload must never send the user somewhere else.
	const url =
		typeof payload.url === 'string' && payload.url.startsWith('/') && !payload.url.startsWith('//')
			? payload.url
			: '/';
	event.waitUntil(
		self.registration.showNotification(payload.title || 'Yoal', {
			body: payload.body ?? '',
			tag: payload.tag,
			icon: '/icons/icon-192.png',
			badge: '/icons/badge-96.png',
			timestamp: payload.timestamp,
			requireInteraction: payload.severity === 'critical',
			data: { url }
		} as NotificationOptions)
	);
});

self.addEventListener('notificationclick', (event) => {
	event.notification.close();
	const path = (event.notification.data as { url?: string } | null)?.url ?? '/';
	const target = new URL(path, self.location.origin).href;
	event.waitUntil(
		(async () => {
			const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
			const open = windows.find((client) => new URL(client.url).origin === self.location.origin);
			if (open) {
				await open.focus();
				if (open.url !== target) await open.navigate(target).catch(() => undefined);
				return;
			}
			await self.clients.openWindow(target);
		})()
	);
});

// The browser rotated the subscription (expired keys, push service migration): re-register it so
// alerts keep arriving without the owner opening Platform → Notification channels.
self.addEventListener('pushsubscriptionchange', (event) => {
	const change = event as Event & {
		oldSubscription?: PushSubscription | null;
		newSubscription?: PushSubscription | null;
		waitUntil(promise: Promise<unknown>): void;
	};
	change.waitUntil(
		(async () => {
			const subscription =
				change.newSubscription ??
				(change.oldSubscription?.options
					? await self.registration.pushManager.subscribe(change.oldSubscription.options)
					: null);
			if (!subscription) return;
			await fetch('/settings/notifications/push', {
				method: 'POST',
				credentials: 'same-origin',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					subscription: subscription.toJSON(),
					previousEndpoint: change.oldSubscription?.endpoint ?? null
				})
			});
		})().catch(() => undefined)
	);
});
