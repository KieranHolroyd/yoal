import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, nodeLogBatchSchema, type FeatureFlags, type NodeLogBatch } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';
import type { UnifiedLogRow } from './log-store/sqlite-sources.ts';
import { unifiedRowToLogRecord } from './log-store/sqlite-sources.ts';
import { PLATFORM_LOG_ORG_ID } from './log-record-ingest.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-log-records-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
const clock = 1_764_000_000_000;
const features: { -readonly [K in keyof FeatureFlags]: FeatureFlags[K] } = { ...DEFAULT_FEATURES };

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
		features,
		now: () => clock,
	},
});

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

function joinNode(name: string): string {
	return core.nodes.join({ token: core.nodes.createJoinToken(principal, name).token, name }).nodeId;
}

async function project(slug: string): Promise<{ id: string; orgId: string; deploymentId: string }> {
	await core.projects.create(principal, {
		name: slug,
		slug,
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	const row = core.projects.requireRow(principal, slug);
	const deployment = await core.deployments.deployEntries(
		principal,
		row,
		[{ path: 'index.html', data: new TextEncoder().encode('<h1>hi</h1>') }],
		{ promote: true },
	);
	return { id: row.id, orgId: row.orgId, deploymentId: deployment.id };
}

function addWorkload(id: string, p: { id: string; orgId: string; deploymentId: string }, nodeId: string): void {
	opened.sqlite.run(
		`INSERT INTO workloads (id, org_id, project_id, deployment_id, node_id, runtime, status, spec_json, memory_mb, cpus, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 'process', 'running', '{}', 128, 1, ?, ?)`,
		[id, p.orgId, p.id, p.deploymentId, nodeId, clock, clock],
	);
}

function batch(input: unknown): NodeLogBatch {
	return nodeLogBatchSchema.parse(input);
}

function rows(where: string, ...params: string[]): Array<Record<string, unknown>> {
	return opened.sqlite.query(`SELECT * FROM log_records WHERE ${where} ORDER BY seq`).all(...params) as Array<Record<string, unknown>>;
}

function failure(fn: () => unknown): { status?: number; message: string } {
	try {
		fn();
	} catch (error) {
		return error as { status?: number; message: string };
	}
	throw new Error('expected a failure');
}

describe('LogService.appendRecords', () => {
	test('a workload batch lands in its project, only from the node that runs it', async () => {
		const nodeId = joinNode('worker-a');
		const p = await project('records-app');
		addWorkload('wld_records', p, nodeId);
		const seen: UnifiedLogRow[][] = [];
		core.logs.onAppend.push((inserted) => seen.push(inserted));
		try {
			const result = core.logs.appendRecords(
				nodeId,
				batch({
					target: { kind: 'workload', workloadId: 'wld_records-r1' },
					records: [
						{
							ts: clock - 5,
							source: 'otlp',
							severityNumber: 17,
							body: '\u001b[31mcharge failed\u001b[0m\u0000',
							attributes: { 'http.route': '/v1/orders' },
							resource: { 'service.name': 'spoofed', 'deployment.id': 'dep_spoofed', 'telemetry.sdk.language': 'nodejs' },
							traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
							spanId: '00f067aa0ba902b7',
							requestId: 'req-1',
							channel: 'stderr',
						},
					],
				}),
			);
			expect(result).toEqual({ stored: 1 });
		} finally {
			core.logs.onAppend.pop();
		}
		const [row] = rows('scope_id = ?', p.id);
		expect(row).toMatchObject({
			org_id: p.orgId,
			scope_kind: 'project',
			stream: `deployment:${p.deploymentId}`,
			source: 'otlp',
			channel: 'stderr',
			severity_number: 17,
			body: 'charge failed',
			trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
			span_id: '00f067aa0ba902b7',
			request_id: 'req-1',
			project_id: p.id,
			deployment_id: p.deploymentId,
			node_id: nodeId,
			ts: clock - 5,
			observed_ts: clock,
		});
		// Server-stamped resource keys win over the node's payload; other keys are kept.
		expect(JSON.parse(String(row!.resource))).toEqual({
			'service.name': 'records-app',
			'deployment.id': p.deploymentId,
			'telemetry.sdk.language': 'nodejs',
			replica: '1',
			'host.id': nodeId,
			'host.name': 'worker-a',
		});
		expect(JSON.parse(String(row!.attributes))).toEqual({ 'http.route': '/v1/orders' });

		// The listener got the inserted rows with their seq, readable as LogRecords.
		expect(seen).toHaveLength(1);
		const record = unifiedRowToLogRecord(seen[0]![0]!);
		expect(record).toMatchObject({
			id: `lr:${row!.seq}`,
			orgId: p.orgId,
			scope: { kind: 'project', id: p.id },
			severity: 'error',
			body: 'charge failed',
			requestId: 'req-1',
		});

		// Another node may not write into this workload.
		const other = joinNode('worker-b');
		const refused = failure(() =>
			core.logs.appendRecords(other, batch({ target: { kind: 'workload', workloadId: 'wld_records' }, records: [{ ts: clock, source: 'otlp', body: 'x' }] })),
		);
		expect(refused.status).toBe(403);
		expect(rows('scope_id = ?', p.id)).toHaveLength(1);

		// An unknown workload (removed between read and POST) is an empty, successful drain.
		expect(core.logs.appendRecords(nodeId, batch({ target: { kind: 'workload', workloadId: 'wld_gone' }, records: [{ ts: clock, source: 'otlp', body: 'x' }] }))).toEqual({ stored: 0 });
	});

	test('only a node that serves the host may post its access lines', async () => {
		const edge = core.ingressSet.nodes()[0]!;
		const worker = joinNode('worker-site');
		expect(core.ingressSet.isIngress(worker)).toBe(false);
		const p = await project('spoofed');
		const post = (nodeId: string) =>
			core.logs.appendRecords(
				nodeId,
				batch({
					target: { kind: 'site', host: 'spoofed.sites.test' },
					records: [{ ts: clock, source: 'access', severityNumber: 13, body: 'GET /x 404 1ms' }],
					dropped: 50,
				}),
			);
		// A worker without the project's route is refused, and nothing is stored or counted.
		expect(failure(() => post(worker))).toMatchObject({ status: 403 });
		expect(rows('scope_id = ?', p.id)).toEqual([]);
		expect(opened.sqlite.query('SELECT * FROM log_drop_counts WHERE scope_id = ?').all(p.id)).toEqual([]);
		expect(opened.sqlite.query("SELECT * FROM log_ingest_daily WHERE scope_id = ?").all(p.id)).toEqual([]);
		// The ingress serves every site.
		expect(post(edge)).toEqual({ stored: 1 });
		// A worker holding the project's workload serves its route too.
		addWorkload('wl_site_1', p, worker);
		expect(post(worker)).toEqual({ stored: 1 });
		// A host no project serves lands on the posting node's own edge scope.
		const other = joinNode('worker-stray');
		expect(
			core.logs.appendRecords(other, batch({ target: { kind: 'site', host: 'stray.example.org' }, records: [{ ts: clock, source: 'access', severityNumber: 9, body: 'GET / 200 1ms' }] })),
		).toEqual({ stored: 1 });
		expect(rows("stream = 'site:stray.example.org'")).toEqual([expect.objectContaining({ org_id: PLATFORM_LOG_ORG_ID, scope_kind: 'edge', scope_id: other })]);
	});
});

describe('AI logs (docs/AI.md §10, §7.8)', () => {
	function addAiServer(id: string, orgId: string | null, nodeId: string, name: string): void {
		opened.sqlite.run(
			`INSERT INTO ai_servers (id, scope, org_id, project_id, name, model_id, engine, engine_version, node_id, memory_mb, device_json, idle_json, limits_json, direct_json, status, created_at, updated_at)
			 VALUES (?, ?, ?, NULL, ?, 'aim_1', 'llama.cpp', 'b6000', ?, 2048, '{}', '{}', '{}', '{}', 'starting', ?, ?)`,
			[id, orgId ? 'dedicated' : 'shared', orgId, name, nodeId, clock, clock],
		);
	}
	// The auth tables are the control plane's; a minimal one is enough to tell a live org from a gone one.
	const ensureOrg = () => {
		opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT)');
		opened.sqlite.run("INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org_1', 'Acme', 'acme', 'x')");
	};

	test("a model server's output lands in its ai scope, only from its node", () => {
		ensureOrg();
		const nodeId = joinNode('ai-worker');
		addAiServer('ais_logs1', 'org_1', nodeId, 'chat');
		const stored = core.logs.appendRuntime(nodeId, {
			workloadId: 'ais_logs1',
			lines: [
				{ ts: clock - 10, stream: 'stderr', level: 'error', message: 'Error: initializing image: pull access denied (403)' },
				{ ts: clock - 5, stream: 'stdout', level: 'info', message: 'server listening on 0.0.0.0:8080' },
			],
		});
		expect(stored).toBe(2);
		const lines = rows("scope_kind = 'ai' AND scope_id = ?", 'ais_logs1');
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatchObject({ org_id: 'org_1', stream: 'server', source: 'runtime', channel: 'stderr', severity_number: 17, node_id: nodeId });
		expect(JSON.parse(String(lines[0]!.resource))['ai.server']).toBe('chat');

		// The agent's lifecycle lines use the same target.
		expect(
			core.logs.appendRecords(
				nodeId,
				batch({
					target: { kind: 'workload', workloadId: 'ais_logs1' },
					records: [{ ts: clock, source: 'system', channel: 'system', severityNumber: 17, body: 'The model server could not start: weights' }],
				}),
			),
		).toEqual({ stored: 1 });
		expect(rows("scope_kind = 'ai' AND scope_id = ? AND source = 'system'", 'ais_logs1')).toHaveLength(1);

		const other = joinNode('ai-other');
		expect(failure(() => core.logs.appendRuntime(other, { workloadId: 'ais_logs1', lines: [{ ts: clock, stream: 'stdout', level: 'info', message: 'x' }] }))).toMatchObject({ status: 403 });
		// A server removed between the read and the POST is an empty drain.
		expect(core.logs.appendRuntime(nodeId, { workloadId: 'ais_gone', lines: [{ ts: clock, stream: 'stdout', level: 'info', message: 'x' }] })).toBe(0);
	});

	test("a shared server's output is platform-only", () => {
		const nodeId = joinNode('ai-shared-node');
		addAiServer('ais_shared1', null, nodeId, 'nsfw');
		core.logs.appendRuntime(nodeId, { workloadId: 'ais_shared1', lines: [{ ts: clock, stream: 'stderr', level: 'error', message: 'onnx load failed' }] });
		const [row] = rows("stream = 'ai-server:ais_shared1'");
		expect(row).toMatchObject({ org_id: PLATFORM_LOG_ORG_ID, scope_kind: 'platform', scope_id: nodeId });
		expect(rows("scope_kind = 'ai' AND scope_id = 'ais_shared1'")).toEqual([]);
	});

	test('gateway lines: ingress only, dedicated server scope or the org scope', () => {
		ensureOrg();
		const edge = core.ingressSet.nodes()[0]!;
		const worker = joinNode('ai-not-ingress');
		addAiServer('ais_gw1', 'org_1', worker, 'gw-chat');
		addAiServer('ais_gw_shared', null, worker, 'gw-shared');
		const line = { ts: clock, source: 'access' as const, severityNumber: 17, body: 'POST /v1/chat/completions 502 model_unavailable', requestId: 'req_1' };
		const post = (nodeId: string, target: { orgId: string; serverId?: string }) =>
			core.logs.appendRecords(nodeId, batch({ target: { kind: 'ai', ...target }, records: [line] }));

		expect(failure(() => post(worker, { orgId: 'org_1' }))).toMatchObject({ status: 403 });
		expect(post(edge, { orgId: 'org_1', serverId: 'ais_gw1' })).toEqual({ stored: 1 });
		expect(rows("scope_kind = 'ai' AND scope_id = 'ais_gw1'")[0]).toMatchObject({ org_id: 'org_1', stream: 'gateway', source: 'access', request_id: 'req_1' });
		// A shared server, or a server of another org, falls back to the caller's org scope.
		expect(post(edge, { orgId: 'org_1', serverId: 'ais_gw_shared' })).toEqual({ stored: 1 });
		expect(post(edge, { orgId: 'org_1' })).toEqual({ stored: 1 });
		expect(rows("scope_kind = 'ai' AND scope_id = 'org_1'")).toHaveLength(2);
		// An org that does not exist stores nothing.
		expect(post(edge, { orgId: 'org_gone' })).toEqual({ stored: 0 });
	});

	test('the Explorer lists and reads AI scopes for the org', async () => {
		ensureOrg();
		const scopes = core.logExplorer.readableScopes(principal).filter((scope) => scope.kind === 'ai');
		expect(scopes.map((scope) => `${scope.id}=${scope.name}`)).toEqual(
			expect.arrayContaining(['org_1=gateway', 'ais_logs1=chat', 'ais_gw1=gw-chat']),
		);
		expect(scopes.some((scope) => scope.id === 'ais_shared1')).toBe(false);
		const result = await core.logExplorer.search(principal, {
			scopes: [{ kind: 'ai', id: 'ais_logs1' }],
			from: clock - 60_000,
			to: clock + 60_000,
		});
		expect(result.records.map((record) => record.body)).toEqual(
			expect.arrayContaining(['Error: initializing image: pull access denied (403)', 'server listening on 0.0.0.0:8080']),
		);
		expect(result.records[0]!.scopeName).toBe('chat');
	});
});
