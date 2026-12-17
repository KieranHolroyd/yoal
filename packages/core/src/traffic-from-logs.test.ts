import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { trafficFromAccessLogs, weightedPercentile } from './traffic-from-logs.ts';

/** Traffic estimated from edge access lines when ClickHouse is not installed (D438). */
const MINUTE = 60_000;
const t0 = Date.UTC(2026, 11, 15, 12, 0);
let clock = t0 + 10 * MINUTE;
const dir = mkdtempSync(join(tmpdir(), 'yoal-traffic-logs-'));
const opened = createDb({ path: ':memory:' });
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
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
		now: () => clock,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const stranger = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_9', role: 'owner' });
let projectId = '';
const window = { from: t0, to: t0 + 2 * MINUTE, interval: '1m' as const };

function access(row: { project: string; host?: string; ts: number; status: number; duration: number; bytes?: number; path?: string; source?: string }) {
	opened.sqlite.run(
		`INSERT INTO log_records (org_id, scope_kind, scope_id, stream, source, severity_number, body, attributes, project_id, ts, observed_ts)
		 VALUES ('org_1', 'project', ?, ?, ?, 9, 'GET / 200', ?, ?, ?, ?)`,
		[
			row.project,
			`site:${row.host ?? 'shop.test'}`,
			row.source ?? 'access',
			JSON.stringify({
				'http.status': String(row.status),
				duration_ms: String(row.duration),
				bytes: String(row.bytes ?? 0),
				'http.path': row.path ?? '/',
			}),
			row.project,
			row.ts,
			row.ts,
		],
	);
}

beforeAll(async () => {
	const created = await core.projects.create(owner, {
		name: 'shop',
		slug: 'shop',
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	projectId = core.projects.requireRow(owner, created.slug).id;
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('weightedPercentile', () => {
	test('reads the value where the cumulative weight reaches q', () => {
		expect(weightedPercentile([], 0.5)).toBe(0);
		expect(
			weightedPercentile(
				[
					[10, 30],
					[50, 1],
					[1000, 2],
				],
				0.5,
			),
		).toBe(10);
		expect(
			weightedPercentile(
				[
					[1000, 2],
					[10, 30],
					[50, 1],
				],
				0.95,
			),
		).toBe(1000);
	});
});

describe('trafficFromAccessLogs', () => {
	test('weights sampled 2xx/3xx lines and counts everything else once', () => {
		for (let i = 0; i < 3; i++) access({ project: 'prj_a', ts: t0 + i * 1000, status: 200, duration: 10, bytes: 100, path: '/home' });
		access({ project: 'prj_a', ts: t0 + MINUTE + 5, status: 500, duration: 1000, path: '/api' });
		access({ project: 'prj_a', ts: t0 + MINUTE + 6, status: 500, duration: 1000, path: '/api' });
		access({ project: 'prj_a', host: 'www.shop.test', ts: t0 + 2 * MINUTE, status: 404, duration: 50, path: '/missing' });
		// Outside the range, another project, and an app line: all left out.
		access({ project: 'prj_a', ts: t0 - 1, status: 200, duration: 10 });
		access({ project: 'prj_b', ts: t0 + 5, status: 500, duration: 10 });
		access({ project: 'prj_a', ts: t0 + 5, status: 500, duration: 10, source: 'runtime' });

		const result = trafficFromAccessLogs(opened.sqlite, { projectIds: ['prj_a'], ...window }, () => 0.1);
		expect(result.lines).toBe(6);
		expect(result.truncated).toBe(false);
		const { totals, series, hosts, topPaths, topReferrers, projects } = result.report;
		expect(totals).toMatchObject({ requests: 33, status2xx: 30, status4xx: 1, status5xx: 2, bytes: 3000 });
		expect(totals.durationP50Ms).toBe(10);
		expect(totals.durationP95Ms).toBe(1000);
		expect(series.map((point) => point.requests)).toEqual([30, 2, 1]);
		expect(series[0]!.bucket).toBe(new Date(t0).toISOString());
		expect(hosts.map((row) => [row.key, row.requests])).toEqual([
			['shop.test', 32],
			['www.shop.test', 1],
		]);
		expect(projects).toEqual([expect.objectContaining({ key: 'prj_a', requests: 33 })]);
		expect(topPaths[0]).toEqual({ key: '/home', count: 30 });
		expect(topReferrers).toEqual([]);

		// One host only, and a full sample rate counts every line once.
		const one = trafficFromAccessLogs(opened.sqlite, { projectIds: ['prj_a'], host: 'shop.test', ...window }, () => 1);
		expect(one.report.totals.requests).toBe(5);
		expect(trafficFromAccessLogs(opened.sqlite, { projectIds: [], ...window }, () => 1).lines).toBe(0);
	});
});

describe('MetricsService without telemetry', () => {
	test('a project with no access lines keeps the telemetry-off payload', async () => {
		const view = await core.metrics.trafficForProject(owner, 'shop', window);
		expect(view.permitted).toBe(true);
		expect(view.available).toBe(false);
		expect(view.estimated).toBeUndefined();
	});

	test('access lines turn into an estimated report, scoped to the caller', async () => {
		access({ project: projectId, ts: t0 + 10, status: 200, duration: 20 });
		access({ project: projectId, ts: t0 + 20, status: 502, duration: 300 });
		const view = await core.metrics.trafficForProject(owner, 'shop', window);
		expect(view.available).toBe(true);
		expect(view.estimated).toEqual({ source: 'access-logs', lines: 2, truncated: false });
		expect(view.installed).toBe(false);
		// The default edge sample rate is 10%.
		expect(view.report.totals).toMatchObject({ requests: 11, status2xx: 10, status5xx: 1 });

		const overview = await core.metrics.trafficOverview(owner, window);
		expect(overview.estimated?.lines).toBe(2);
		expect(overview.report.projects.map((row) => row.key)).toEqual([projectId]);

		const other = await core.metrics.trafficOverview(stranger, window);
		expect(other.report.totals.requests).toBe(0);
		expect(other.estimated).toBeUndefined();
	});
});

describe('trafficFromAccessLogs org scope', () => {
	test('an orgId predicate reads only that org, and matches the unscoped answer for the owner', () => {
		access({ project: projectId, ts: t0 + 5_000, status: 200, duration: 20 });
		const base = { projectIds: [projectId], from: window.from, to: window.to, interval: '1m' as const };
		const scoped = trafficFromAccessLogs(opened.sqlite, { ...base, orgId: 'org_1' }, () => 1);
		const unscoped = trafficFromAccessLogs(opened.sqlite, base, () => 1);
		expect(scoped.lines).toBeGreaterThan(0);
		expect(scoped.report).toEqual(unscoped.report);
		const other = trafficFromAccessLogs(opened.sqlite, { ...base, orgId: 'org_9' }, () => 1);
		expect(other.lines).toBe(0);
	});
});
