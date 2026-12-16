import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from '../orgs.ts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { inQuietHours, safeHref } from './notifications.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-inbox-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-12-13T12:00:00Z');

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
const inbox = core.inbox;

const owner = buildPrincipal({ kind: 'user', userId: 'user_o', orgId: 'org_a', role: 'owner' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_v', orgId: 'org_a', role: 'viewer' });
const other = buildPrincipal({ kind: 'user', userId: 'user_x', orgId: 'org_b', role: 'owner' });
const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_b', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('activities', () => {
	test('track upserts by source id and is visible to the org only', () => {
		const id = inbox.activities.track({
			source: 'operation',
			sourceId: 'op_1',
			kind: 'project.delete',
			title: 'Delete 3 projects',
			orgId: 'org_a',
			status: 'running',
			progress: { done: 1, total: 3 },
			actor: { type: 'user', id: 'user_o', name: 'Owner' },
		})!;
		expect(id).toStartWith('act_');
		expect(inbox.activities.track({ source: 'operation', sourceId: 'op_1', kind: 'project.delete', title: 'Delete 3 projects', orgId: 'org_a' })).toBe(id);
		const view = inbox.activities.get(owner, id);
		expect(view.status).toBe('running');
		expect(view.progress).toEqual({ done: 1, total: 3, failed: 0 });
		expect(view.following).toBe(true);
		expect(view.startedAt).not.toBeNull();
		expect(inbox.activities.get(viewer, id).following).toBe(false);
		expect(() => inbox.activities.get(other, id)).toThrow();
		expect(inbox.activities.overview(owner).active.map((a) => a.id)).toContain(id);
		expect(inbox.activities.overview(other).active).toHaveLength(0);
	});

	test('finishing notifies followers once, and a late update does not reopen it', () => {
		const id = inbox.activities.forSource(owner, 'operation', 'op_1')!.id;
		clock += 5_000;
		inbox.activities.update('operation', 'op_1', { status: 'succeeded', progress: { done: 3, total: 3 }, message: 'Moved 3 projects to the trash.' });
		inbox.activities.update('operation', 'op_1', { status: 'succeeded' });
		const view = inbox.activities.get(owner, id);
		expect(view.finishedAt).not.toBeNull();
		const mine = inbox.notifications.list(owner, { filter: 'all' }).notifications.filter((n) => n.activityId === id);
		expect(mine).toHaveLength(1);
		expect(mine[0]!.topic).toBe('activity.succeeded');
		expect(mine[0]!.severity).toBe('success');
		expect(mine[0]!.title).toBe('Delete 3 projects finished');
		// Only the follower.
		expect(inbox.notifications.list(viewer, { filter: 'all' }).notifications.filter((n) => n.activityId === id)).toHaveLength(0);
		inbox.activities.update('operation', 'op_1', { status: 'running' });
		expect(inbox.activities.get(owner, id).status).toBe('succeeded');
	});

	test('a failure with a broadcast tells the org once and the actor personally', () => {
		const id = inbox.activities.track({
			source: 'build',
			sourceId: 'bld_1',
			kind: 'build',
			title: 'Build of web',
			orgId: 'org_a',
			status: 'running',
			actor: { type: 'user', id: 'user_o' },
			broadcast: { failure: 'deployment.failed' },
		})!;
		inbox.activities.follow(viewer, id);
		inbox.activities.update('build', 'bld_1', { status: 'failed', error: 'exit 1' });
		const viewerSees = inbox.notifications.list(viewer, { filter: 'all' }).notifications.filter((n) => n.activityId === id);
		expect(viewerSees.map((n) => n.topic)).toEqual(['deployment.failed']);
		const ownerSees = inbox.notifications.list(owner, { filter: 'all' }).notifications.filter((n) => n.activityId === id);
		// The broadcast skips its actor; the actor's own follow notification remains.
		expect(ownerSees.map((n) => n.topic)).toEqual(['activity.failed']);
		expect(ownerSees[0]!.body).toBe('exit 1');
	});

	test('platform activities are for platform admins; private ones for their actor', () => {
		const platform = inbox.activities.track({ source: 'self-update', sourceId: 'run_1', kind: 'self-update', title: 'Update to v1', orgId: null, visibility: 'platform' })!;
		expect(inbox.activities.get(admin, platform).id).toBe(platform);
		expect(() => inbox.activities.get(owner, platform)).toThrow();
		const mine = inbox.activities.track({ source: 'cloud-shell', sourceId: 'csh_1', kind: 'cloud-shell', title: 'Cloud shell', orgId: 'org_a', visibility: 'private', actor: { type: 'user', id: 'user_v' } })!;
		expect(inbox.activities.get(viewer, mine).id).toBe(mine);
		expect(() => inbox.activities.get(owner, mine)).toThrow();
	});

	test('cancel and log go through the registered source handler', async () => {
		let cancelled = '';
		inbox.activities.registerSource('pipeline', {
			cancel: (_principal, sourceId) => {
				cancelled = sourceId;
				inbox.activities.update('pipeline', sourceId, { status: 'cancelled' });
			},
			log: () => ['one', 'two'],
		});
		const id = inbox.activities.track({ source: 'pipeline', sourceId: 'run_9', kind: 'pipeline', title: 'CI', orgId: 'org_a', status: 'running', cancellable: true, hasLog: true })!;
		expect(inbox.activities.get(owner, id).cancellable).toBe(true);
		expect((await inbox.activities.log(owner, id)).lines).toEqual(['one', 'two']);
		const after = await inbox.activities.cancel(owner, id);
		expect(cancelled).toBe('run_9');
		expect(after.status).toBe('cancelled');
		expect(after.cancellable).toBe(false);
		await expect(inbox.activities.cancel(owner, id)).rejects.toThrow();
	});

	test('wait resolves when the activity finishes', async () => {
		const id = inbox.activities.track({ source: 'flow', sourceId: 'flw_w', kind: 'database.move', title: 'Move db', orgId: 'org_a', status: 'running' })!;
		setTimeout(() => inbox.activities.update('flow', 'flw_w', { status: 'succeeded' }), 20);
		const view = await inbox.activities.wait(owner, id, 2);
		expect(view.status).toBe('succeeded');
	});

	test('sweep fails silent activities and drops old finished ones', () => {
		const id = inbox.activities.track({ source: 'deployment', sourceId: 'dep_stale', kind: 'deployment', title: 'Deploy', orgId: 'org_a', status: 'running' })!;
		clock += 7 * 60 * 60 * 1000;
		inbox.activities.sweep(30);
		expect(inbox.activities.get(owner, id).status).toBe('failed');
		clock += 31 * 24 * 60 * 60 * 1000;
		inbox.activities.sweep(30);
		expect(() => inbox.activities.get(owner, id)).toThrow();
	});

	test('a mirror re-reporting the same state publishes nothing; openFor lists unfinished rows', () => {
		const events: string[] = [];
		const off = inbox.bus.subscribe((event) => {
			if (event.kind === 'activity') events.push(event.activityId);
		});
		const id = inbox.activities.track({ source: 'node-drain', sourceId: 'node_1:1', kind: 'node.drain', title: 'Drain one', orgId: null, visibility: 'platform', status: 'running', message: '2 left', progress: { done: 0, total: 2 } })!;
		inbox.activities.update('node-drain', 'node_1:1', { status: 'running', message: '2 left', progress: { done: 0, total: 2 } });
		expect(events).toEqual([id]);
		expect(inbox.activities.openFor('node-drain')).toEqual([{ sourceId: 'node_1:1', total: 2 }]);
		inbox.activities.update('node-drain', 'node_1:1', { status: 'succeeded', message: 'Clear', progress: { done: 2, total: 2 } });
		expect(events).toEqual([id, id]);
		expect(inbox.activities.openFor('node-drain')).toEqual([]);
		off();
	});
});

describe('notifications', () => {
	test('audiences: user, org with permission, platform', () => {
		inbox.notifications.publish({ topic: 'system', title: 'Just for you', audience: { type: 'user', userId: 'user_v' } });
		inbox.notifications.publish({ topic: 'alert.firing', title: 'Owners only', audience: { type: 'org', orgId: 'org_a', permission: 'project:delete' } });
		inbox.notifications.publish({ topic: 'update.available', title: 'Admins', audience: { type: 'platform' } });
		const titles = (principal: typeof owner) => inbox.notifications.list(principal, { filter: 'all' }).notifications.map((n) => n.title);
		expect(titles(viewer)).toContain('Just for you');
		expect(titles(viewer)).not.toContain('Owners only');
		expect(titles(owner)).toContain('Owners only');
		expect(titles(owner)).not.toContain('Just for you');
		expect(titles(admin)).toContain('Admins');
		expect(titles(owner)).not.toContain('Admins');
	});

	test('an older visible notification is listed even behind many invisible newer ones', () => {
		const member = buildPrincipal({ kind: 'user', userId: 'user_c_m', orgId: 'org_c', role: 'viewer' });
		inbox.notifications.publish({ topic: 'system', title: 'Older but mine', audience: { type: 'user', userId: 'user_c_m' } });
		for (let i = 0; i < 90; i++) {
			clock += 1_000;
			inbox.notifications.publish({ topic: 'alert.firing', title: `Admins ${i}`, audience: { type: 'org', orgId: 'org_c', permission: 'project:delete' } });
		}
		const page = inbox.notifications.list(member, { filter: 'all', limit: 5 });
		expect(page.notifications.map((n) => n.title)).toEqual(['Older but mine']);
		expect(page.next).toBeNull();
		expect(inbox.notifications.unreadCount(member)).toBe(1);
	});

	test('the actor does not hear about their own action unless asked', () => {
		inbox.notifications.publish({ topic: 'deployment.promoted', title: 'Promoted by owner', audience: { type: 'org', orgId: 'org_a' }, actorUserId: 'user_o' });
		expect(inbox.notifications.list(owner, { filter: 'all' }).notifications.map((n) => n.title)).not.toContain('Promoted by owner');
		expect(inbox.notifications.list(viewer, { filter: 'all' }).notifications.map((n) => n.title)).toContain('Promoted by owner');
	});

	test('grouping folds repeats and makes them unread again', () => {
		const first = inbox.notifications.publish({ topic: 'alert.firing', title: 'CPU high', audience: { type: 'org', orgId: 'org_b' }, groupKey: 'cpu' })!;
		inbox.notifications.mark(other, [first.id], 'read');
		expect(inbox.notifications.get(other, first.id)!.readAt).not.toBeNull();
		clock += 60_000;
		const second = inbox.notifications.publish({ topic: 'alert.firing', title: 'CPU still high', audience: { type: 'org', orgId: 'org_b' }, groupKey: 'cpu' })!;
		expect(second.id).toBe(first.id);
		const view = inbox.notifications.get(other, first.id)!;
		expect(view.count).toBe(2);
		expect(view.title).toBe('CPU still high');
		expect(view.readAt).toBeNull();
	});

	test('read, archive, unread, snooze and counts', () => {
		const n = inbox.notifications.publish({ topic: 'system', title: 'Snooze me', audience: { type: 'user', userId: 'user_x' } })!;
		const before = inbox.notifications.unreadCount(other);
		expect(inbox.notifications.mark(other, [n.id], 'read').unread).toBe(before - 1);
		inbox.notifications.mark(other, [n.id], 'archived');
		expect(inbox.notifications.list(other, { filter: 'inbox' }).notifications.map((x) => x.id)).not.toContain(n.id);
		expect(inbox.notifications.list(other, { filter: 'archived' }).notifications.map((x) => x.id)).toContain(n.id);
		inbox.notifications.mark(other, [n.id], 'unread');
		expect(inbox.notifications.list(other, { filter: 'unread' }).notifications.map((x) => x.id)).toContain(n.id);
		inbox.notifications.snooze(other, [n.id], new Date(clock + 3_600_000).toISOString());
		expect(inbox.notifications.list(other, { filter: 'inbox' }).notifications.map((x) => x.id)).not.toContain(n.id);
		clock += 3_600_001;
		expect(inbox.notifications.list(other, { filter: 'unread' }).notifications.map((x) => x.id)).toContain(n.id);
		expect(() => inbox.notifications.snooze(other, [n.id], new Date(clock - 1).toISOString())).toThrow();
		// Someone else's notification cannot be touched.
		expect(inbox.notifications.mark(owner, [n.id], 'read').changed).toBe(0);
		inbox.notifications.mark(other, 'all', 'read');
		expect(inbox.notifications.unreadCount(other)).toBe(0);
	});

	test('unsafe links are dropped', () => {
		expect(safeHref('/projects/x')).toBe('/projects/x');
		expect(safeHref('//evil.test')).toBeNull();
		expect(safeHref('javascript:alert(1)')).toBeNull();
		expect(safeHref('https://example.test/a')).toBe('https://example.test/a');
	});

	test('preferences keep required topics in-app and decide push delivery', async () => {
		const saved = inbox.notifications.setPreferences(owner, {
			topics: { 'access.request': { inApp: false, push: false }, 'alert.firing': { push: true } },
			quietHours: null,
			desktop: false,
			followOwn: false,
		});
		expect(saved.topics['access.request']).toEqual({ push: false });
		expect(inbox.notifications.preferences('user_o').desktop).toBe(false);
		const pushed: string[][] = [];
		inbox.notifications.setDelivery({ push: async (ids) => void pushed.push(ids) });
		opened.sqlite.run(`CREATE TABLE IF NOT EXISTS member (id TEXT, organizationId TEXT, userId TEXT, role TEXT, createdAt INTEGER)`);
		opened.sqlite.run(`CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, email TEXT, role TEXT)`);
		opened.sqlite.run(`INSERT INTO member VALUES ('m1','org_a','user_o','owner',0), ('m2','org_a','user_v','viewer',0)`);
		opened.sqlite.run(`INSERT INTO "user" VALUES ('user_o','o@test',NULL), ('user_v','v@test',NULL)`);
		inbox.notifications.publish({ topic: 'alert.firing', title: 'Push to owner', audience: { type: 'org', orgId: 'org_a' } });
		await Bun.sleep(10);
		expect(pushed).toEqual([['user_o']]);
		inbox.notifications.setDelivery({});
	});

	test('mark all read reports exactly what it changed, so it can be undone', () => {
		const user = buildPrincipal({ kind: 'user', userId: 'user_undo', orgId: 'org_u', role: 'owner' });
		const to = { type: 'user' as const, userId: 'user_undo' };
		const unread = inbox.notifications.publish({ topic: 'system', title: 'Unread', audience: to })!;
		const read = inbox.notifications.publish({ topic: 'system', title: 'Already read', audience: to })!;
		const snoozed = inbox.notifications.publish({ topic: 'system', title: 'Snoozed', audience: to })!;
		inbox.notifications.mark(user, [read.id], 'read');
		inbox.notifications.snooze(user, [snoozed.id], new Date(clock + 3_600_000).toISOString());
		const result = inbox.notifications.mark(user, 'all', 'read');
		expect(result.newlyRead).toEqual([unread.id]);
		expect(inbox.notifications.unreadCount(user)).toBe(0);
		// Undo: only the one that was unread comes back.
		inbox.notifications.mark(user, result.newlyRead!, 'unread');
		expect(inbox.notifications.list(user, { filter: 'unread' }).notifications.map((x) => x.id)).toEqual([unread.id]);
		expect(inbox.notifications.mark(user, [read.id], 'archived').newlyRead).toBeUndefined();
	});

	test('archiving a snoozed (receipted, unread) notification marks it read', () => {
		const user = buildPrincipal({ kind: 'user', userId: 'user_arch', orgId: 'org_a', role: 'owner' });
		const n = inbox.notifications.publish({ topic: 'system', title: 'Snoozed then archived', audience: { type: 'user', userId: 'user_arch' } })!;
		inbox.notifications.snooze(user, [n.id], new Date(clock + 3_600_000).toISOString());
		expect(inbox.notifications.get(user, n.id)!.readAt).toBeNull();
		inbox.notifications.mark(user, [n.id], 'archived');
		expect(inbox.notifications.get(user, n.id)!.readAt).not.toBeNull();
		inbox.notifications.mark(user, [n.id], 'unarchived');
		expect(inbox.notifications.list(user, { filter: 'unread' }).notifications.map((x) => x.id)).not.toContain(n.id);
	});

	test('dismissed cards persist per person and survive a preferences save', () => {
		const user = buildPrincipal({ kind: 'user', userId: 'user_cards', orgId: 'org_a', role: 'owner' });
		expect(inbox.notifications.preferences('user_cards').dismissedCards).toEqual([]);
		expect(inbox.notifications.setCardDismissed(user, 'overview.get-started', true)).toEqual(['overview.get-started']);
		// Dismissing twice keeps one entry; another person is unaffected.
		expect(inbox.notifications.setCardDismissed(user, 'overview.get-started', true)).toEqual(['overview.get-started']);
		expect(inbox.notifications.preferences('user_o').dismissedCards).toEqual([]);
		// The preferences page saves channels only; the dismissal stays.
		inbox.notifications.setPreferences(user, { topics: {}, quietHours: null, desktop: true, followOwn: true });
		expect(inbox.notifications.preferences('user_cards').dismissedCards).toEqual(['overview.get-started']);
		expect(inbox.notifications.setCardDismissed(user, 'overview.get-started', false)).toEqual([]);
		expect(() => inbox.notifications.setCardDismissed(user, ' ', true)).toThrow();
	});

	test('quiet hours wrap midnight', () => {
		const prefs = { topics: {}, desktop: true, followOwn: true, dismissedCards: [], quietHours: { enabled: true, start: '22:00', end: '07:00', timezone: 'UTC' } };
		expect(inQuietHours(prefs, Date.parse('2026-12-13T23:30:00Z'))).toBe(true);
		expect(inQuietHours(prefs, Date.parse('2026-12-13T06:59:00Z'))).toBe(true);
		expect(inQuietHours(prefs, Date.parse('2026-12-13T12:00:00Z'))).toBe(false);
	});
});

describe('notices and the snapshot', () => {
	test('a dismissible notice hides until its version changes', async () => {
		let version = 'v1';
		inbox.notices.register('update-available', () => ({
			id: 'update-available',
			severity: 'info',
			title: 'Update',
			body: 'New release',
			href: '/settings/updates',
			actionLabel: 'Update',
			presentation: 'inbox',
			hideOn: [],
			dismissible: true,
			version,
		}));
		expect((await inbox.notices.forPrincipal(owner)).map((n) => n.id)).toContain('update-available');
		inbox.notices.dismiss(owner, 'update-available', 'v1');
		expect((await inbox.notices.forPrincipal(owner)).map((n) => n.id)).not.toContain('update-available');
		version = 'v2';
		expect((await inbox.notices.forPrincipal(owner)).map((n) => n.id)).toContain('update-available');
	});

	test('snapshot carries everything the bell needs and the bus sees writes', async () => {
		const seen: string[] = [];
		const off = inbox.bus.subscribe((event) => seen.push(event.kind));
		inbox.notifications.publish({ topic: 'system', title: 'Bus', audience: { type: 'user', userId: 'user_o' } });
		inbox.activities.track({ source: 'deployment', sourceId: 'dep_bus', kind: 'deployment', title: 'Deploy', orgId: 'org_a' });
		off();
		expect(seen).toEqual(['notification', 'activity']);
		const snapshot = await inbox.snapshot(owner);
		expect(snapshot.unread).toBeGreaterThan(0);
		expect(snapshot.activities.active.map((a) => a.sourceId)).toContain('dep_bus');
		expect(snapshot.cursor).toBe(inbox.bus.cursor);
	});

	test('activities list/overview and notifications mark avoid per-row N+1 read queries (D516)', () => {
		const user = buildPrincipal({ kind: 'user', userId: 'user_batch', orgId: 'org_batch', role: 'owner' });
		const followedIds = new Set<string>();
		for (let i = 0; i < 30; i++) {
			clock += 10;
			const id = inbox.activities.track({
				orgId: 'org_batch',
				source: 'build',
				sourceId: `bld_batch_${i}`,
				kind: 'build',
				title: `Batch build ${i}`,
				status: i < 20 ? 'running' : 'succeeded',
			})!;
			if (i % 2 === 0) {
				inbox.activities.follow(user, id);
				followedIds.add(id);
			}
		}

		const notifIds: string[] = [];
		for (let i = 0; i < 30; i++) {
			clock += 10;
			const created = inbox.notifications.publish({
				topic: 'alert.firing',
				title: `Batch alert ${i}`,
				audience: { type: 'org', orgId: 'org_batch' },
			})!;
			notifIds.push(created.id);
		}
		// Pre-mark one read and one snoozed so newlyRead filtering is verified.
		inbox.notifications.mark(user, [notifIds[0]!], 'read');
		inbox.notifications.snooze(user, [notifIds[1]!], new Date(clock + 60_000).toISOString());

		const countReads = <T>(fn: () => T): { result: T; queries: number } => {
			let queries = 0;
			const origQuery = opened.sqlite.query.bind(opened.sqlite);
			const mutable = opened.sqlite as unknown as { query: (...args: unknown[]) => unknown };
			mutable.query = (...args: unknown[]) => {
				queries++;
				return (origQuery as (...a: unknown[]) => unknown)(...args);
			};
			try {
				return { result: fn(), queries };
			} finally {
				mutable.query = origQuery as (...a: unknown[]) => unknown;
			}
		};

		const listed = countReads(() => inbox.activities.list(user, { limit: 30 }));
		expect(listed.result.activities).toHaveLength(30);
		expect(listed.result.activities.filter((a) => a.following).map((a) => a.id).sort()).toEqual([...followedIds].sort());
		expect(listed.queries).toBeLessThanOrEqual(4);

		const overview = countReads(() => inbox.activities.overview(user));
		expect(overview.result.active).toHaveLength(20);
		expect(overview.result.recent).toHaveLength(10);
		expect(
			[...overview.result.active, ...overview.result.recent]
				.filter((a) => a.following)
				.map((a) => a.id)
				.sort(),
		).toEqual([...followedIds].sort());
		expect(overview.queries).toBeLessThanOrEqual(6);

		const markedAll = countReads(() => inbox.notifications.mark(user, 'all', 'read'));
		expect(markedAll.result.newlyRead).toHaveLength(28);
		expect(markedAll.result.newlyRead).not.toContain(notifIds[0]!);
		expect(markedAll.result.newlyRead).not.toContain(notifIds[1]!);
		expect(markedAll.queries).toBeLessThanOrEqual(8);

		inbox.notifications.mark(user, notifIds, 'unread');
		const markedIds = countReads(() => inbox.notifications.mark(user, notifIds, 'read'));
		expect(markedIds.result.newlyRead).toHaveLength(30);
		expect(markedIds.queries).toBeLessThanOrEqual(8);
	});
});
