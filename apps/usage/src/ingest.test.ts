import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { FEATURE_FLAGS, usageCapabilityKeys, usageMetricKeys, usagePageKeys } from '@yoal/contracts';
import { handleUsageRequest, RateLimiter } from './http.ts';
import { readPing } from './ingest.ts';
import { MAX_NAMES_PER_GROUP, UsageStore } from './store.ts';

const NOW = Date.parse('2026-12-29T16:10:00.000Z');
const HOUR = 3_600_000;

let counter = 0;
function installId(n: number): string {
	return n.toString(16).padStart(32, '0').replace(/^0/, 'a');
}

function ping(overrides: Record<string, unknown> = {}, install = 1): Record<string, unknown> {
	counter += 1;
	return {
		v: 1,
		id: `usagetest${String(counter).padStart(12, '0')}`,
		installId: installId(install),
		sentAt: '2026-12-29T16:09:58.000Z',
		version: '0.23.9',
		os: 'linux',
		arch: 'x64',
		metrics: Object.fromEntries(usageMetricKeys.map((key) => [key, 2])),
		features: ['FUNCTIONS'],
		capabilities: ['email'],
		...overrides
	};
}

function setup() {
	const db = new Database(':memory:');
	const logs: string[] = [];
	const store = new UsageStore(db, 400, (line) => logs.push(line));
	const post = (body: unknown, raw?: string) =>
		handleUsageRequest(
			new Request('https://ae.test/api/v1/ping', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: raw ?? JSON.stringify(body)
			}),
			{ store, now: () => NOW, limiter: new RateLimiter(1_000, 60_000), log: (line) => logs.push(line) }
		);
	return { db, store, logs, post };
}

/** Every flag a 0.23.x install can send, including the five the November bundle never knew. */
const TODAYS_FLAGS = [...new Set([...Object.keys(FEATURE_FLAGS), 'AI', 'CRON', 'KUBERNETES', 'REGIONS', 'STEERING'])];

describe('intake', () => {
	test("a ping with today's full flag list is accepted (the 19 November regression)", async () => {
		const { post, store } = setup();
		const response = await post(ping({ features: TODAYS_FLAGS, capabilities: [...usageCapabilityKeys] }));
		expect(response.status).toBe(202);
		const stats = store.stats(NOW, 30);
		for (const flag of ['AI', 'CRON', 'KUBERNETES', 'REGIONS', 'STEERING'])
			expect(stats.features.find((item) => item.name === flag)?.installs).toBe(1);
	});

	test('a flag, capability, metric and group nobody has defined are stored and shown', async () => {
		const { post, store } = setup();
		const response = await post(
			ping({
				features: ['FUNCTIONS', 'TELEPORT'],
				capabilities: ['email', 'quantumBackups'],
				metrics: { projects: 3, warpDrives: 7 },
				gadgets: { widgets: 4, sprockets: 0 },
				runtimes: ['bun', 'node']
			})
		);
		expect(response.status).toBe(202);
		const stats = store.stats(NOW, 30);
		expect(stats.features.find((item) => item.name === 'TELEPORT')?.installs).toBe(1);
		expect(stats.capabilities.find((item) => item.name === 'quantumBackups')?.installs).toBe(1);
		expect(stats.metrics.warpDrives).toEqual({ installs: 1, total: 7, average: 7, median: 7 });
		const gadgets = stats.groups.find((group) => group.name === 'gadgets');
		expect(gadgets?.kind).toBe('counts');
		expect(gadgets?.reporting).toBe(1);
		const runtimes = stats.groups.find((group) => group.name === 'runtimes');
		expect(runtimes?.kind).toBe('list');
		expect(runtimes?.kind === 'list' && runtimes.items.map((item) => [item.name, item.installs, item.known])).toEqual([
			['bun', 1, false],
			['node', 1, false]
		]);
	});

	test('free text, oversized names, addresses and ids are dropped; the rest of the ping is kept', async () => {
		const { post, store, logs } = setup();
		const response = await post(
			ping({
				features: ['FUNCTIONS', 'has spaces', 'x'.repeat(49), '192.168.0.10', 'ab'.repeat(16), 'kieran@example.com', 42],
				metrics: { projects: 3, note: 'free text', negative: -1, fraction: 1.5, huge: 1e12 },
				hostname: 'my-server.example.com',
				comment: 'a sentence with personal data in it',
				'Bad Group': ['A'],
				nested: { deep: { deeper: { deepest: 1 } } },
				count: 5
			})
		);
		expect(response.status).toBe(202);
		expect(await response.json()).toMatchObject({ ok: true, dropped: expect.any(Number) });
		const stats = store.stats(NOW, 30);
		expect(stats.features.filter((item) => item.installs > 0).map((item) => item.name)).toEqual(['FUNCTIONS']);
		expect(Object.keys(stats.metrics).filter((key) => stats.metrics[key]!.installs > 0)).toEqual(['projects']);
		const names = stats.groups.map((group) => group.name);
		for (const name of ['hostname', 'comment', 'Bad Group', 'count']) expect(names).not.toContain(name);
		// The log names fields and counts, never a value.
		const line = logs.find((entry) => entry.startsWith('stored a ping'))!;
		expect(line).toContain('features: 6 entries');
		expect(line).not.toContain('example.com');
		expect(line).not.toContain('personal');
		expect(line).not.toContain('192.168');
	});

	test('a malformed identity field is still refused', async () => {
		const { post } = setup();
		for (const [field, value] of [
			['installId', 'not-hex'],
			['id', 'short'],
			['sentAt', 'yesterday'],
			['v', 0]
		] as const) {
			const response = await post(ping({ [field]: value }));
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: 'invalid_ping', field });
		}
		expect((await post(null, '[1,2,3]')).status).toBe(400);
	});

	test('a malformed version, OS or arch is replaced, not refused', () => {
		const result = readPing(ping({ version: 'my laptop', os: 'Linux 6.1', arch: 42 }));
		expect(result.ok && [result.ping.version, result.ping.os, result.ping.arch]).toEqual(['unknown', 'other', 'other']);
	});

	test('a newer protocol version is read by shape', async () => {
		const { post } = setup();
		expect((await post(ping({ v: 2 }))).status).toBe(202);
	});

	test('the exact pre-D526 ping shape (an 0.15 install) is accepted', async () => {
		const { post, store } = setup();
		const old = {
			v: 1,
			id: 'usageb3f9ff4dd4b448fe8c0d9c6040910737',
			installId: 'ad1e61ebd81cdd5701be1cd8376784f0',
			sentAt: '2026-11-18T23:15:12.799Z',
			version: '0.15.2',
			os: 'linux',
			arch: 'x64',
			metrics: Object.fromEntries(usageMetricKeys.map((key) => [key, 1])),
			features: ['FUNCTIONS', 'BROKERS', 'DB_AUTO_PROMOTE'],
			capabilities: ['telemetryStore', 'email']
		};
		expect((await post(old)).status).toBe(202);
		const stats = store.stats(NOW, 30);
		expect(stats.installs.total).toBe(1);
		expect(stats.metrics.projects?.installs).toBe(1);
		expect(stats.pages.reporting).toBe(0);
	});

	test('a retried ping is stored once', async () => {
		const { post, store } = setup();
		const body = ping();
		expect(await (await post(body)).json()).toEqual({ ok: true, duplicate: false });
		expect(await (await post(body)).json()).toEqual({ ok: true, duplicate: true });
		expect(store.stats(NOW, 30).pings.total).toBe(1);
	});
});

describe('pages', () => {
	test('pings with and without pages: installs without them are not reporting, not zero', async () => {
		const { post, store } = setup();
		await post(ping({ pages: { projects: { opens30d: 40, days30d: 12 }, 'settings.api-keys': { opens30d: 2, days30d: 1 } } }, 1));
		await post(ping({ pages: { projects: { opens30d: 10, days30d: 4 }, logs: { opens30d: 3, days30d: 3 } } }, 2));
		await post(ping({ pages: {} }, 3));
		await post(ping({}, 4));
		const { pages } = store.stats(NOW, 30);
		expect(pages.reporting).toBe(3);
		expect(pages.opened[0]).toEqual({ name: 'projects', installs: 2, opens: 50, medianDays: 8, known: true });
		expect(pages.opened.find((item) => item.name === 'settings.api-keys')).toMatchObject({ installs: 1, opens: 2, medianDays: 1 });
		expect(pages.unopened).toContain('overview');
		expect(pages.unopened).not.toContain('projects');
		expect(pages.unopened.length).toBe(usagePageKeys.length - 3);
	});

	test('a page the collector has never heard of is stored and shown', async () => {
		const { post, store } = setup();
		await post(ping({ pages: { 'settings.brand-new': { opens30d: 1, days30d: 1 } } }));
		const { pages } = store.stats(NOW, 30);
		expect(pages.opened).toEqual([{ name: 'settings.brand-new', installs: 1, opens: 1, medianDays: 1, known: false }]);
	});

	test('a later ping replaces an install\'s pages; only the latest counts', async () => {
		const { post, store } = setup();
		await post(ping({ pages: { projects: { opens30d: 1, days30d: 1 } } }, 1));
		await new Promise((resolve) => setTimeout(resolve, 2));
		const db = (store as unknown as { db: Database }).db;
		db.run('UPDATE pings SET received_at = received_at - 3600000');
		await post(ping({ pages: { logs: { opens30d: 2, days30d: 2 } } }, 1));
		const { pages } = store.stats(NOW, 30);
		expect(pages.opened.map((item) => item.name)).toEqual(['logs']);
	});
});

describe('junk guard', () => {
	test(`a group holds at most ${MAX_NAMES_PER_GROUP} unknown names; contract names still get in`, () => {
		const { store } = setup();
		for (let batch = 0; batch < 3; batch++) {
			const names = Array.from({ length: 150 }, (_, i) => `JUNK_${batch}_${i}`);
			store.recordRaw(ping({ features: names }, 10 + batch), NOW - HOUR);
		}
		const result = store.recordRaw(ping({ features: ['JUNK_NEW', 'FUNCTIONS', 'AI'] }, 20), NOW);
		expect(result.dropped.join()).toContain('features: 1 new name (group is full)');
		const stats = store.stats(NOW, 30);
		const names = new Set(stats.features.map((item) => item.name));
		expect(names.has('FUNCTIONS') && names.has('AI')).toBe(true);
		expect(names.has('JUNK_NEW')).toBe(false);
		expect(stats.features.filter((item) => item.name.startsWith('JUNK_')).length).toBe(MAX_NAMES_PER_GROUP);
	});

	test('a group that arrives in a different shape is dropped from that ping', () => {
		const { store } = setup();
		const result = store.recordRaw(ping({ features: { FUNCTIONS: 1 } }), NOW);
		expect(result.dropped.join()).toContain('features (arrived as a counts, stored as a list)');
	});
});

describe('migration', () => {
	test('pings and installs stored before D526 survive and are rewritten into groups', () => {
		const db = new Database(':memory:');
		db.run(`CREATE TABLE installs (install_id TEXT PRIMARY KEY, first_seen_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL,
			first_version TEXT NOT NULL, last_version TEXT NOT NULL, os TEXT NOT NULL, arch TEXT NOT NULL, pings INTEGER NOT NULL DEFAULT 0)`);
		db.run(`CREATE TABLE pings (id TEXT PRIMARY KEY, install_id TEXT NOT NULL, received_at INTEGER NOT NULL, sent_at INTEGER NOT NULL,
			version TEXT NOT NULL, payload_json TEXT NOT NULL)`);
		const old = ping({ features: ['FUNCTIONS', 'PITR'] }, 7);
		const at = NOW - 2 * HOUR;
		db.query('INSERT INTO pings VALUES (?, ?, ?, ?, ?, ?)').run(old.id as string, old.installId as string, at, at, '0.15.2', JSON.stringify(old));
		db.query('INSERT INTO pings VALUES (?, ?, ?, ?, ?, ?)').run('usagebrokenrow000000', old.installId as string, at - HOUR, at, '0.15.2', '{not json');
		db.query("INSERT INTO installs VALUES (?, ?, ?, '0.15.2', '0.15.2', 'linux', 'x64', 2)").run(old.installId as string, at - HOUR, at);

		const logs: string[] = [];
		const store = new UsageStore(db, 400, (line) => logs.push(line));
		expect(logs).toEqual(['migrated 1 of 2 stored pings to the generic format']);
		expect(db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM pings').get()?.count).toBe(2);
		const payload = JSON.parse(db.query<{ payload_json: string }, [string]>('SELECT payload_json FROM pings WHERE id = ?').get(old.id as string)!.payload_json);
		expect(payload.groups.features).toEqual({ kind: 'list', names: ['FUNCTIONS', 'PITR'] });
		expect(db.query<{ payload_json: string }, []>("SELECT payload_json FROM pings WHERE id = 'usagebrokenrow000000'").get()?.payload_json).toBe('{not json');

		const stats = store.stats(NOW, 30);
		expect(stats.installs.total).toBe(1);
		expect(stats.features.find((item) => item.name === 'PITR')?.installs).toBe(1);
		expect(store.installs().rows[0]).toMatchObject({ pings: 2, features: 2, projects: 2 });

		// Opening it again does nothing more.
		const again: string[] = [];
		new UsageStore(db, 400, (line) => again.push(line));
		expect(again).toEqual([]);
	});
});
