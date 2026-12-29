import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, usagePingSchema, type NoticeView, type UsagePageKey } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

const DAY = 86_400_000;
const START = Date.parse('2026-12-20T10:00:00Z');
const dir = mkdtempSync(join(tmpdir(), 'yoal-page-openings-'));
let clock = START;
let core: Core;
let sqlite: ReturnType<typeof createDb>['sqlite'];

beforeEach(() => {
	clock = START;
	const opened = createDb({ path: ':memory:' });
	sqlite = opened.sqlite;
	core = createCore({
		db: opened.db,
		sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			features: { ...DEFAULT_FEATURES },
			now: () => clock
		}
	});
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'viewer' });
const open = (page: UsagePageKey, times = 1) => {
	for (let i = 0; i < times; i++) core.pageOpenings.record(page);
};
const stored = () =>
	sqlite.query<{ day: string; page: string; opens: number }, []>('SELECT * FROM page_openings ORDER BY day, page').all();

describe('counting is off until somebody asks for it', () => {
	const counted = () => {
		open('logs');
		return Object.keys(core.pageOpenings.totals()).length > 0;
	};

	test('a new install counts nothing, and neither does one that opted in before D527', () => {
		expect(counted()).toBe(false);
		oldOptIn();
		expect(counted()).toBe(false);
		expect(core.pageOpenings.flush()).toBe(0);
	});

	test('it follows the report: on with a yes, off again when reporting stops or the answer is no', () => {
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		expect(core.pageOpenings.counting()).toBe(true);
		core.usageAnalytics.setEnabled(admin, { enabled: false });
		expect(core.pageOpenings.counting()).toBe(false);
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		core.usageAnalytics.setPagesIncluded(admin, false);
		expect(core.pageOpenings.counting()).toBe(false);
	});

	test('the switch counts for this install alone, without sending anything', () => {
		core.pageOpenings.setCounting(admin, true);
		expect(counted()).toBe(true);
		expect(core.usageAnalytics.view(admin)).toMatchObject({ enabled: false, pages: { answer: null } });
	});

	test('a yes to sharing lifts an earlier off', () => {
		oldOptIn();
		core.pageOpenings.setCounting(admin, false);
		core.usageAnalytics.setPagesIncluded(admin, true);
		expect(core.usageAnalytics.view(admin).pages).toEqual({ answer: 'yes', counting: true, included: true });
	});
});

describe('page openings (D527)', () => {
	beforeEach(() => core.pageOpenings.setCounting(admin, true));

	test('openings stay in memory until a flush, and reads include them', () => {
		open('projects', 3);
		open('logs');
		expect(stored()).toEqual([]);
		expect(core.pageOpenings.totals()).toEqual({
			projects: { opens30d: 3, days30d: 1 },
			logs: { opens30d: 1, days30d: 1 }
		});
		expect(core.pageOpenings.flush()).toBe(2);
		open('projects', 2);
		core.pageOpenings.flush();
		expect(stored()).toEqual([
			{ day: '2026-12-20', page: 'logs', opens: 1 },
			{ day: '2026-12-20', page: 'projects', opens: 5 }
		]);
	});

	test('an idle flush writes nothing', () => {
		const before = sqlite.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n;
		expect(core.pageOpenings.flush()).toBe(0);
		expect(sqlite.query<{ n: number }, []>('SELECT total_changes() AS n').get()!.n).toBe(before);
	});

	test('a failed write keeps the openings for the next flush', () => {
		open('projects', 2);
		sqlite.run('ALTER TABLE page_openings RENAME TO away');
		expect(() => core.pageOpenings.flush()).toThrow();
		sqlite.run('ALTER TABLE away RENAME TO page_openings');
		core.pageOpenings.flush();
		expect(stored()).toEqual([{ day: '2026-12-20', page: 'projects', opens: 2 }]);
	});

	test('the table has nowhere to put a person, an organisation or a time', () => {
		const columns = sqlite.query<{ name: string }, []>('PRAGMA table_info(page_openings)').all();
		expect(columns.map((column) => column.name)).toEqual(['day', 'page', 'opens']);
	});

	test('the window is 30 days, today included, and older days are pruned', () => {
		open('audit');
		core.pageOpenings.flush();
		clock = START + 29 * DAY;
		open('audit', 4);
		expect(core.pageOpenings.view(admin)).toMatchObject({
			since: '2026-12-20',
			pages: [{ page: 'audit', opens: 5, days: 2 }]
		});
		expect(core.pageOpenings.prune()).toBe(0);
		core.pageOpenings.flush();
		clock += DAY;
		expect(core.pageOpenings.totals()).toEqual({ audit: { opens30d: 4, days30d: 1 } });
		expect(core.pageOpenings.prune()).toBe(1);
		expect(stored().map((row) => row.day)).toEqual(['2027-01-18']);
	});

	test('a key this release does not know is ignored, stored or sent', () => {
		core.pageOpenings.record('/projects/secret-name' as UsagePageKey);
		sqlite.run("INSERT INTO page_openings (day, page, opens) VALUES ('2026-12-20', 'from-the-future', 9)");
		expect(core.pageOpenings.totals()).toEqual({});
	});

	test('switched off, nothing is counted; clearing removes written and unwritten counts', () => {
		open('projects');
		core.pageOpenings.flush();
		open('projects');
		core.pageOpenings.setCounting(admin, false);
		open('projects');
		expect(core.pageOpenings.view(admin)).toMatchObject({ counting: false, pages: [{ opens: 2 }] });
		core.pageOpenings.clear(admin);
		core.pageOpenings.flush();
		expect(core.pageOpenings.view(admin)).toMatchObject({ since: null, pages: [] });
		expect(stored()).toEqual([]);
	});

	test('only platform admins see or change it', () => {
		expect(() => core.pageOpenings.view(member)).toThrow();
		expect(() => core.pageOpenings.clear(member)).toThrow();
		expect(() => core.pageOpenings.setCounting(member, false)).toThrow();
		expect(() => core.usageAnalytics.setPagesIncluded(member, true)).toThrow();
	});

	test('the maintenance sweep writes them', async () => {
		open('nodes');
		await core.maintenance.run();
		expect(stored()).toEqual([{ day: '2026-12-20', page: 'nodes', opens: 1 }]);
	});
});

/** What an install that opted in before D527 has stored. */
function oldOptIn(): void {
	const value = JSON.stringify({ enabled: true, installId: 'a'.repeat(32), consentedAt: 1, consentedBy: 'user_1' });
	sqlite.run("INSERT INTO settings (key, value, updated_at) VALUES ('usage.analytics', ?, 1)", [value]);
}

/** Answer every report with one status, and keep the bodies. */
function collector(status: () => number) {
	const bodies: Array<Record<string, unknown>> = [];
	const spy = spyOn(globalThis, 'fetch').mockImplementation((async (_url: unknown, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body)));
		return new Response(null, { status: status() });
	}) as unknown as typeof fetch);
	return { bodies, [Symbol.dispose]: () => spy.mockRestore() };
}

describe('page openings in the daily report', () => {
	test('a new opt-in sends them, and the preview says so first', async () => {
		using sent = collector(() => 202);
		expect(core.usageAnalytics.preview(admin).pages).toEqual({});
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		open('projects', 2);
		const pages = { projects: { opens30d: 2, days30d: 1 } };
		expect(core.usageAnalytics.view(admin).pages).toEqual({ answer: 'yes', counting: true, included: true });
		await core.usageAnalytics.tick();
		expect(usagePingSchema.parse(sent.bodies[0]).pages).toEqual(pages);
	});

	test('an install that opted in before keeps the old report until somebody says yes', async () => {
		using sent = collector(() => 202);
		oldOptIn();
		open('projects');
		// Saving the form again (a new endpoint, say) is not an answer.
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		expect(core.usageAnalytics.view(admin).pages).toEqual({ answer: null, counting: false, included: false });
		await core.usageAnalytics.tick();
		expect(sent.bodies[0]).not.toHaveProperty('pages');

		core.usageAnalytics.setPagesIncluded(admin, true);
		open('projects');
		await core.usageAnalytics.send();
		expect(sent.bodies[1]!.pages).toEqual({ projects: { opens30d: 1, days30d: 1 } });

		core.usageAnalytics.setPagesIncluded(admin, false);
		await core.usageAnalytics.send();
		expect(sent.bodies[2]).not.toHaveProperty('pages');
	});

	test('a no survives turning reporting off and on again', () => {
		oldOptIn();
		core.usageAnalytics.setPagesIncluded(admin, false);
		core.usageAnalytics.setEnabled(admin, { enabled: false });
		expect(core.usageAnalytics.preview(admin)).not.toHaveProperty('pages');
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		expect(core.usageAnalytics.view(admin).pages.answer).toBe('no');
	});

	test('with counting off nothing about pages is sent, whatever was agreed', () => {
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		open('projects');
		core.pageOpenings.setCounting(admin, false);
		expect(core.usageAnalytics.preview(admin)).not.toHaveProperty('pages');
	});

	test('the schema refuses a page outside the list and any extra field', () => {
		const ping = core.usageAnalytics.preview(admin);
		expect(usagePingSchema.safeParse(ping).success).toBe(true);
		const count = { opens30d: 1, days30d: 1 };
		expect(usagePingSchema.safeParse({ ...ping, pages: { '/projects/shop': count } }).success).toBe(false);
		expect(usagePingSchema.safeParse({ ...ping, pages: { projects: { ...count, user: 'x' } } }).success).toBe(false);
	});
});

describe('the notice when reports keep failing', () => {
	const notice = async (principal = admin): Promise<NoticeView | undefined> =>
		(await core.inbox.notices.forPrincipal(principal)).find((item) => item.id === 'usage-reporting-failing');

	test('three failed days raise it for platform admins, and the next success clears it', async () => {
		let status = 400;
		using _ = collector(() => status);
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		const changed = spyOn(core.inbox.notices, 'changed');
		for (const day of [1, 2]) {
			await core.usageAnalytics.tick();
			expect(core.usageAnalytics.view(admin).failedDays).toBe(day);
			expect(await notice()).toBeUndefined();
			clock += DAY + 60_000;
		}
		expect(changed).toHaveBeenCalledTimes(0);
		await core.usageAnalytics.tick();
		expect(await notice()).toMatchObject({ severity: 'warning', href: '/settings/usage-analytics' });
		expect((await notice())!.body).toContain('3 days in a row. Last error: The collector answered HTTP 400. ');
		expect(await notice(member)).toBeUndefined();
		expect(changed).toHaveBeenCalledTimes(1);

		// Hidden, it stays hidden while the same streak goes on.
		core.inbox.notices.dismiss(admin, 'usage-reporting-failing', (await notice())!.version);
		clock += DAY + 60_000;
		await core.usageAnalytics.tick();
		expect(core.usageAnalytics.view(admin).failedDays).toBe(4);
		expect(await notice()).toBeUndefined();
		core.inbox.notices.restore(admin, 'usage-reporting-failing');
		expect(await notice()).toBeDefined();

		status = 202;
		await core.usageAnalytics.send();
		expect(core.usageAnalytics.view(admin).failedDays).toBe(0);
		expect(await notice()).toBeUndefined();
	});

	test('several failed tries on one day are one day', async () => {
		using _ = collector(() => 500);
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		for (let i = 0; i < 4; i++) await core.usageAnalytics.send();
		expect(core.usageAnalytics.view(admin).failedDays).toBe(1);
	});

	test('turning reporting off clears it', async () => {
		using _ = collector(() => 500);
		core.usageAnalytics.setEnabled(admin, { enabled: true });
		for (let i = 0; i < 3; i++) {
			await core.usageAnalytics.tick();
			clock += DAY + 60_000;
		}
		expect(await notice()).toBeDefined();
		core.usageAnalytics.setEnabled(admin, { enabled: false });
		expect(await notice()).toBeUndefined();
	});
});
