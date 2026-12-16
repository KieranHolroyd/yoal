import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builderSpecSchema, dashboardTemplates, type BuilderSpec, type QueryResult } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { aggregateFacts, type DatasetFact } from './observability-sqlite.ts';

/** SQLite dashboard datasets and templates (D432) and dashboard snapshots (D433). */
const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 15, 12, 30);
const dir = mkdtempSync(join(tmpdir(), 'yoal-obs-snap-'));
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
const viewer = buildPrincipal({ kind: 'user', userId: 'user_3', orgId: 'org_1', role: 'viewer' });
const stranger = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_2', role: 'owner' });

afterAll(() => {
	core.logExplorer.tailBus.closeAll();
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Builder specs here are tables unless they say otherwise. */
const spec = (input: Record<string, unknown>): BuilderSpec => builderSpecSchema.parse({ timeSeries: false, ...input });

// Two standalone error targets (no Yoal project needed), one in another org.
const run = (sql: string, args: Array<string | number | null>) => opened.sqlite.run(sql, args);
for (const [target, org] of [
	['ext_web', 'org_1'],
	['ext_other', 'org_2'],
] as const)
	run(
		`INSERT INTO app_error_projects (project_id, org_id, name, kind, enabled, created_at, updated_at) VALUES (?, ?, ?, 'standalone', 1, ?, ?)`,
		[target, org, target, clock, clock],
	);
const issue = (id: string, target: string, level: string, firstSeen: number, regressedAt: number | null = null) =>
	run(
		`INSERT INTO app_error_issues (id, project_id, fingerprint, platform, environment, name, message, level, status, event_count, first_seen_at, last_seen_at, regressed_at)
		VALUES (?, ?, ?, 'node', 'production', 'Error', 'boom', ?, 'unresolved', 0, ?, ?, ?)`,
		[id, target, id, level, firstSeen, firstSeen, regressedAt],
	);
const hourly = (issueId: string, hour: number, count: number) => run(`INSERT INTO app_error_hourly (issue_id, hour, count) VALUES (?, ?, ?)`, [issueId, hour, count]);
const thisHour = Math.floor(clock / HOUR) * HOUR;
issue('iss_a', 'ext_web', 'error', thisHour - 5 * HOUR);
issue('iss_b', 'ext_web', 'warning', thisHour - 2 * HOUR, thisHour - HOUR);
issue('iss_x', 'ext_other', 'error', thisHour - 2 * HOUR);
hourly('iss_a', thisHour - 2 * HOUR, 4);
hourly('iss_a', thisHour - HOUR, 6);
hourly('iss_b', thisHour - HOUR, 3);
hourly('iss_x', thisHour - HOUR, 100);

const range = { from: new Date(clock - 6 * HOUR).toISOString(), to: new Date(clock).toISOString() };

describe('aggregateFacts', () => {
	const facts: DatasetFact[] = [
		{ ts: 0, dims: { node: 'a', status: 'online', mode: 'edge' }, values: { up: 1, disk_used_bytes: 10 } },
		{ ts: 0, dims: { node: 'b', status: 'offline', mode: 'worker' }, values: { up: 0, disk_used_bytes: 30 } },
	];
	const options = { fromMs: 0, toMs: HOUR, maxDataPoints: 100, variables: {} };

	test('groups, sums and sorts by the first metric, largest first', () => {
		const result = aggregateFacts(spec({ dataset: 'nodes', metrics: [{ field: 'disk_used_bytes', agg: 'sum' }], groupBy: ['node'] }), facts, options);
		expect(result.columns.map((column) => column.name)).toEqual(['node', 'disk_used_bytes']);
		expect(result.rows).toEqual([
			['b', 30],
			['a', 10],
		]);
	});

	test('filters by dimension, and variables resolve', () => {
		const result = aggregateFacts(
			spec({ dataset: 'nodes', metrics: [{ field: 'up', agg: 'sum' }], filters: [{ field: 'mode', op: 'eq', value: '$mode' }] }),
			facts,
			{ ...options, variables: { mode: 'worker' } },
		);
		expect(result.rows).toEqual([[0]]);
	});

	test('a snapshot dataset as a time series is one point with a notice', () => {
		const result = aggregateFacts(spec({ dataset: 'nodes', metrics: [{ field: 'up', agg: 'sum' }], timeSeries: true }), facts, options);
		expect(result.rows).toHaveLength(1);
		expect(result.notice).toMatch(/no history/);
	});

	test('unknown fields are refused with the dataset named', () => {
		expect(() => aggregateFacts(spec({ dataset: 'nodes', metrics: [{ field: 'nope', agg: 'sum' }] }), facts, options)).toThrow(/not a measure of nodes/);
		expect(() => aggregateFacts(spec({ dataset: 'nodes', groupBy: ['project_id'] }), facts, options)).toThrow(/not a dimension/);
	});
});

describe('app_errors dataset', () => {
	const query = (principal = owner, builder: Record<string, unknown>) =>
		core.observability.query(principal, { query: { mode: 'builder', builder: spec(builder) }, range, maxDataPoints: 100, variables: {} });

	test('counts events per level from the hourly table, only for the caller’s org', async () => {
		const result = await query(owner, { dataset: 'app_errors', metrics: [{ field: 'events', agg: 'sum', alias: 'events' }], groupBy: ['level'] });
		expect(result.rows).toEqual([
			['error', 10],
			['warning', 3],
		]);
	});

	test('time series uses hourly buckets', async () => {
		const result = await query(owner, { dataset: 'app_errors', metrics: [{ field: 'events', agg: 'sum', alias: 'events' }], timeSeries: true, interval: '1m' });
		expect(result.intervalSeconds).toBe(3_600);
		expect(result.notice).toMatch(/per hour/);
		expect(result.rows).toEqual([
			[thisHour - 2 * HOUR, 4],
			[thisHour - HOUR, 9],
		]);
	});

	test('new issues and regressions by when they happened; issues counts distinct', async () => {
		const result = await query(owner, {
			dataset: 'app_errors',
			metrics: [
				{ field: 'new_issues', agg: 'sum', alias: 'new' },
				{ field: 'regressions', agg: 'sum', alias: 'regressed' },
				{ field: 'issues', agg: 'sum', alias: 'issues' },
			],
		});
		expect(result.rows).toEqual([[2, 1, 2]]);
	});

	test('works without the telemetry store, and the schema lists it but not nodes for non-admins', async () => {
		const schema = await core.observability.schema(owner);
		expect(schema.installed).toBe(false);
		expect(schema.datasets.map((dataset) => dataset.name)).toContain('app_errors');
		expect(schema.datasets.map((dataset) => dataset.name)).not.toContain('nodes');
	});

	test('nodes are refused for org members', async () => {
		await expect(query(owner, { dataset: 'nodes', metrics: [{ field: 'up', agg: 'sum' }] })).rejects.toThrow(/platform admins/);
		expect(() => core.observability.validateQuery(owner, { mode: 'builder', builder: spec({ dataset: 'nodes', metrics: [{ field: 'up', agg: 'sum' }] }) })).toThrow(
			/platform admins/,
		);
	});
});

describe('dashboard templates', () => {
	test('the App errors template creates a dashboard whose panels all validate', () => {
		const dashboard = core.observability.createFromDrafts(owner, { template: 'app_errors' });
		expect(dashboard.title).toBe(dashboardTemplates.app_errors.title);
		expect(dashboard.spec.panels.length).toBeGreaterThan(3);
	});

	test('the Nodes template needs a platform admin', () => {
		expect(() => core.observability.createFromDrafts(owner, { template: 'nodes' })).toThrow(/platform admins/);
	});
});

describe('dashboard snapshots', () => {
	const dashboard = core.observability.createFromDrafts(owner, {
		title: 'Incident',
		panels: [
			{ viz: 'text', title: 'Notes for $env', options: { text: 'Env: ${env}' } },
			{
				viz: 'table',
				title: 'Errors by level',
				query: { mode: 'builder', builder: spec({ dataset: 'app_errors', metrics: [{ field: 'events', agg: 'sum', alias: 'events' }], groupBy: ['project_id'] }) },
			},
			{ viz: 'stat', title: 'Traffic', query: { mode: 'builder', builder: spec({ dataset: 'traffic', metrics: [{ field: 'requests', agg: 'sum' }] }) } },
		],
	});
	const tokenOf = (url: string) => url.split('/share/dashboards/')[1]!;

	test('freezes panel data; the link opens without an account and counts views', async () => {
		const created = await core.observability.snapshots.create(owner, dashboard.id, { range, variables: { env: 'prod' }, expiresIn: '1h' });
		expect(created.url.startsWith('https://control.test/share/dashboards/')).toBe(true);
		expect(created.snapshot.status).toBe('live');
		const view = core.observability.snapshots.view(tokenOf(created.url));
		expect(view.title).toBe('Incident');
		const [text, table, traffic] = view.panels;
		expect(text!.panel.title).toBe('Notes for prod');
		expect(text!.text).toBe('Env: prod');
		expect((table!.result as QueryResult).rows).toEqual([['ext_web', 13]]);
		expect(table!.result!.sql).toBe('');
		// No ClickHouse here: the panel is frozen with its error, not dropped.
		expect(traffic!.error).toBeTruthy();
		// Names are limited to ids that appear in the results.
		expect(Object.keys(view.names.project)).toEqual([]);
		const listed = core.observability.snapshots.list(owner, dashboard.id);
		expect(listed[0]!.views).toBe(1);
		expect(core.audit.list({ orgId: 'org_1', action: 'dashboard.snapshot_create' })).toHaveLength(1);
		expect(opened.sqlite.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM observability_dashboard_snapshots WHERE token_hash = '${tokenOf(created.url)}'`).get()!.n).toBe(0);
	});

	test('picks panels, and refuses editors-only actions for viewers and other orgs', async () => {
		const panelId = dashboard.spec.panels[0]!.id;
		const created = await core.observability.snapshots.create(owner, dashboard.id, { range, panelIds: [panelId] });
		expect(core.observability.snapshots.view(tokenOf(created.url)).panels).toHaveLength(1);
		await expect(core.observability.snapshots.create(viewer, dashboard.id, { range })).rejects.toThrow();
		await expect(core.observability.snapshots.create(stranger, dashboard.id, { range })).rejects.toThrow(/not found/i);
		expect(() => core.observability.snapshots.list(stranger, dashboard.id)).toThrow();
	});

	test('revoked and expired links answer 410; unknown tokens 404; rows are purged later', async () => {
		const revoked = await core.observability.snapshots.create(owner, dashboard.id, { range, expiresIn: '24h' });
		const summary = core.observability.snapshots.revoke(owner, dashboard.id, revoked.snapshot.id);
		expect(summary.status).toBe('revoked');
		expect(() => core.observability.snapshots.view(tokenOf(revoked.url))).toThrow(/expired or was revoked/);

		const expiring = await core.observability.snapshots.create(owner, dashboard.id, { range, expiresIn: '1h' });
		clock += 2 * HOUR;
		expect(() => core.observability.snapshots.view(tokenOf(expiring.url))).toThrow(/expired or was revoked/);
		expect(core.observability.snapshots.list(owner, dashboard.id).find((item) => item.id === expiring.snapshot.id)!.status).toBe('expired');
		expect(() => core.observability.snapshots.view('A'.repeat(43))).toThrow(/not found/i);

		clock += 8 * 86_400_000;
		expect(core.observability.snapshots.list(owner, dashboard.id)).toEqual([]);
	});
});
