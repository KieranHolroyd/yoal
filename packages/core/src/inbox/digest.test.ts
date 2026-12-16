import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from '../orgs.ts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import type { NotificationTopic } from '@yoal/contracts';
import { localClock } from './notifications.ts';

/** Held quiet-hours email and the daily digest (D437). */
const dir = mkdtempSync(join(tmpdir(), 'yoal-digest-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
// 23:00 UTC: inside 22:00–07:00 quiet hours.
let clock = Date.parse('2026-12-13T23:00:00Z');

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});
const notifications = core.inbox.notifications;
const owner = buildPrincipal({ kind: 'user', userId: 'user_o', orgId: 'org_a', role: 'owner' });

opened.sqlite.run(`CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, email TEXT, role TEXT)`);
opened.sqlite.run(`INSERT INTO "user" VALUES ('user_o','o@test',NULL)`);

const mail: { to: string[]; subject: string; text: string }[] = [];
const pushed: string[][] = [];
// Makes the next email send reject, like an SMTP outage.
let failNextEmail = false;
notifications.setDelivery({
	email: async (to, message) => {
		if (failNextEmail) {
			failNextEmail = false;
			throw new Error('smtp down');
		}
		mail.push({ to, ...message });
	},
	push: async (ids) => void pushed.push(ids),
});

function publish(topic: NotificationTopic, title: string, severity: 'info' | 'critical' = 'info') {
	return notifications.publish({ topic, title, severity, audience: { type: 'user', userId: 'user_o' }, href: '/projects/web' })!;
}

beforeEach(() => {
	mail.length = 0;
	pushed.length = 0;
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('preferences', () => {
	test('an unknown time zone is refused', () => {
		const base = { topics: {}, desktop: true, followOwn: true };
		expect(() =>
			notifications.setPreferences(owner, { ...base, quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'Mars/Olympus' } }),
		).toThrow(/time zone/);
		expect(() => notifications.setPreferences(owner, { ...base, quietHours: null, digest: { enabled: true, hour: 8, timezone: 'Nope' } })).toThrow(
			/time zone/,
		);
		const saved = notifications.setPreferences(owner, { ...base, quietHours: null, digest: { enabled: true, hour: 8, timezone: 'Europe/London' } });
		expect(saved.digest).toEqual({ enabled: true, hour: 8, timezone: 'Europe/London' });
	});

	test('localClock reads the date and hour in a zone', () => {
		expect(localClock('UTC', Date.parse('2026-12-13T23:30:00Z'))).toEqual({ date: '2026-12-13', hour: 23 });
		expect(localClock('Asia/Tokyo', Date.parse('2026-12-13T23:30:00Z'))).toEqual({ date: '2026-12-14', hour: 8 });
		expect(localClock('Not/AZone', Date.parse('2026-12-13T05:00:00Z'))).toEqual({ date: '2026-12-13', hour: 5 });
	});
});

describe('quiet hours hold email', () => {
	test('email waits until quiet hours end, critical goes through, read items are left out', async () => {
		notifications.setPreferences(owner, {
			topics: { 'alert.firing': { email: true, push: true }, 'error.assigned': { email: true } },
			quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'UTC' },
			desktop: true,
			followOwn: true,
		});
		const first = publish('alert.firing', 'CPU high');
		publish('error.assigned', 'Issue assigned to you');
		const read = publish('alert.firing', 'Disk full soon');
		publish('alert.firing', 'Database down', 'critical');
		await Bun.sleep(10);
		// Only the critical one went out live, by push and email.
		expect(mail.map((m) => m.subject)).toEqual(['Yoal: Database down']);
		expect(pushed).toEqual([['user_o']]);
		notifications.mark(owner, [read.id], 'read');

		// Still quiet: nothing more.
		expect((await notifications.digestTick()).held).toBe(0);
		expect(mail).toHaveLength(1);

		clock = Date.parse('2026-12-14T07:05:00Z');
		mail.length = 0;
		expect((await notifications.digestTick()).held).toBe(1);
		expect(mail).toHaveLength(1);
		expect(mail[0]!.to).toEqual(['o@test']);
		expect(mail[0]!.subject).toBe('Yoal: 2 notifications from your quiet hours');
		expect(mail[0]!.text).toContain('CPU high');
		expect(mail[0]!.text).toContain('Issue assigned to you');
		expect(mail[0]!.text).not.toContain('Disk full soon');
		expect(mail[0]!.text).toContain('https://control.test/projects/web');
		expect(first.id).toStartWith('ntf_');

		// Sent once.
		mail.length = 0;
		await notifications.digestTick();
		expect(mail).toHaveLength(0);
	});
});

describe('digest topics during quiet hours', () => {
	test('a digest-only notification held by quiet hours still reaches the daily digest', async () => {
		clock = Date.parse('2026-12-16T23:00:00Z');
		notifications.setPreferences(owner, {
			topics: {},
			quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'UTC' },
			digest: { enabled: true, hour: 8, timezone: 'UTC' },
			desktop: true,
			followOwn: true,
		});
		// activity.succeeded is in-app only by default, so it is a digest topic.
		publish('activity.succeeded', 'Backup finished in quiet hours');
		await Bun.sleep(10);
		expect(mail).toHaveLength(0);

		clock = Date.parse('2026-12-17T08:05:00Z');
		expect((await notifications.digestTick()).digests).toBe(1);
		expect(mail).toHaveLength(1);
		expect(mail[0]!.subject).toBe('Yoal digest for 2026-12-17: 1 unread');
		expect(mail[0]!.text).toContain('Backup finished in quiet hours');
	});
});

describe('daily digest', () => {
	test('topics with no live channel go into one email at the chosen local hour, once a day', async () => {
		clock = Date.parse('2026-12-14T09:00:00Z');
		notifications.setPreferences(owner, {
			topics: { 'alert.firing': { email: true } },
			quietHours: null,
			// 10:00 in Paris is 09:00 UTC in December.
			digest: { enabled: true, hour: 11, timezone: 'Europe/Paris' },
			desktop: true,
			followOwn: true,
		});
		// error.assigned: in-app + push by default, so live: not in the digest.
		publish('error.assigned', 'Assigned live');
		// activity.succeeded: in-app only by default, so it goes into the digest.
		publish('activity.succeeded', 'Backup finished');
		publish('activity.succeeded', 'Deploy finished');
		const archived = publish('activity.succeeded', 'Old news');
		// alert.firing has email on: sent now, not in the digest.
		publish('alert.firing', 'Latency high');
		await Bun.sleep(10);
		expect(mail.map((m) => m.subject)).toEqual(['Yoal: Latency high']);
		notifications.mark(owner, [archived.id], 'archived');

		mail.length = 0;
		// 10:00 local: before the digest hour.
		expect((await notifications.digestTick()).digests).toBe(0);
		clock = Date.parse('2026-12-14T10:30:00Z'); // 11:30 in Paris
		expect((await notifications.digestTick()).digests).toBe(1);
		expect(mail).toHaveLength(1);
		expect(mail[0]!.subject).toBe('Yoal digest for 2026-12-14: 2 unread');
		expect(mail[0]!.text).toContain('Backup finished');
		expect(mail[0]!.text).toContain('Deploy finished');
		expect(mail[0]!.text).not.toContain('Old news');
		expect(mail[0]!.text).not.toContain('Assigned live');

		// A later item the same day waits for tomorrow.
		mail.length = 0;
		publish('activity.succeeded', 'Rebuilt cache');
		await Bun.sleep(10);
		clock = Date.parse('2026-12-14T15:00:00Z');
		expect((await notifications.digestTick()).digests).toBe(0);
		clock = Date.parse('2026-12-15T10:00:00Z');
		await notifications.digestTick();
		expect(mail.map((m) => m.subject)).toEqual(['Yoal digest for 2026-12-15: 1 unread']);
	});

	test('turning the digest off drops what was queued for it', async () => {
		notifications.setPreferences(owner, { topics: {}, quietHours: null, digest: { enabled: true, hour: 0, timezone: 'UTC' }, desktop: true, followOwn: true });
		publish('activity.succeeded', 'Queued then dropped');
		await Bun.sleep(10);
		notifications.setPreferences(owner, { topics: {}, quietHours: null, digest: null, desktop: true, followOwn: true });
		await notifications.digestTick();
		const left = opened.sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM notification_digest_queue').get()!;
		expect(left.n).toBe(0);
		expect(mail).toHaveLength(0);
	});

	test('a failed digest send keeps the items queued and retries on the next tick', async () => {
		clock = Date.parse('2026-12-20T09:00:00Z');
		notifications.setPreferences(owner, { topics: {}, quietHours: null, digest: { enabled: true, hour: 0, timezone: 'UTC' }, desktop: true, followOwn: true });
		publish('activity.succeeded', 'Survives a failed send');
		await Bun.sleep(10);
		const queuedCount = () =>
			opened.sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM notification_digest_queue WHERE reason = 'digest'").get()!.n;

		clock = Date.parse('2026-12-20T10:00:00Z');
		failNextEmail = true;
		// The failure is contained: the tick resolves and no digest is counted as sent.
		expect((await notifications.digestTick()).digests).toBe(0);
		expect(queuedCount()).toBe(1);
		expect(opened.sqlite.query<{ last_date: string }, []>("SELECT last_date FROM notification_digest_state WHERE user_id = 'user_o'").get()?.last_date).not.toBe(
			'2026-12-20',
		);

		// Next tick retries and sends the item.
		expect((await notifications.digestTick()).digests).toBe(1);
		expect(mail.map((m) => m.subject)).toEqual(['Yoal digest for 2026-12-20: 1 unread']);
		expect(queuedCount()).toBe(0);
	});
});
