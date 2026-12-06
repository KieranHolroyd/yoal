import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, nodeLogBatchSchema, type FeatureFlags, type RuntimeLogBatch } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { deriveLogFingerprintKey } from './log-ingest-guard.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-log-guard-'));
const opened = createDb({ path: ':memory:' });
let clock = 1_764_000_000_000;
const features: { -readonly [K in keyof FeatureFlags]: FeatureFlags[K] } = { ...DEFAULT_FEATURES };
const masterKey = new Uint8Array(32).fill(7);
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey,
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		features,
		now: () => clock,
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

interface App {
	id: string;
	slug: string;
	orgId: string;
	deploymentId: string;
	nodeId: string;
	workloadId: string;
}

let nodes = 0;
async function app(slug: string): Promise<App> {
	const nodeName = `node-${++nodes}`;
	const nodeId = core.nodes.join({ token: core.nodes.createJoinToken(owner, nodeName).token, name: nodeName }).nodeId;
	await core.projects.create(owner, { name: slug, slug, runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
	const row = core.projects.requireRow(owner, slug);
	const deployment = await core.deployments.deployEntries(owner, row, [{ path: 'index.html', data: new TextEncoder().encode('<h1>hi</h1>') }], { promote: true });
	const workloadId = `wld_${slug.replace(/-/g, '_')}`;
	opened.sqlite.run(
		`INSERT INTO workloads (id, org_id, project_id, deployment_id, node_id, runtime, status, spec_json, memory_mb, cpus, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 'process', 'running', '{}', 128, 1, ?, ?)`,
		[workloadId, row.orgId, row.id, deployment.id, nodeId, clock, clock],
	);
	return { id: row.id, slug, orgId: row.orgId, deploymentId: deployment.id, nodeId, workloadId };
}

function runtime(target: App, messages: string[]): number {
	const batch: RuntimeLogBatch = {
		workloadId: target.workloadId,
		lines: messages.map((message, index) => ({ message, stream: 'stdout', level: 'info', ts: clock + index })),
	} as RuntimeLogBatch;
	return core.logs.appendRuntime(target.nodeId, batch);
}

function stored(target: App): string[] {
	return opened.sqlite.query<{ message: string }, [string]>('SELECT message FROM log_events WHERE project_id = ? ORDER BY seq').all(target.id).map((row) => row.message);
}



beforeEach(() => {
	core.logQuotas.reset();
	core.ctx.logGuard.setRandom(Math.random);
});

describe('redaction at ingest (docs/LOGS.md §10.4)', () => {
	const SECRET = 'hunter2-correct-horse-battery';

	test('a project secret never reaches SQLite through any append path', async () => {
		const target = await app('redact-secrets');
		await core.secrets.set(owner, { name: 'DB_PASSWORD_VALUE', value: SECRET, projectId: target.id });
		await core.secrets.set(owner, { name: 'APP_MODE', value: 'production-mode-on', type: 'env' });
		expect(core.ctx.logGuard.fingerprintCount('org_1')).toBeGreaterThan(0);

		runtime(target, [`connecting with ${SECRET}`, 'mode production-mode-on']);
		core.logs.appendSystem({ orgId: target.orgId, projectId: target.id, message: `restarted after ${SECRET} rotation` });
		core.logs.appendRecords(
			target.nodeId,
			nodeLogBatchSchema.parse({
				target: { kind: 'workload', workloadId: target.workloadId },
				records: [{ ts: clock, source: 'otlp', body: `otlp ${Buffer.from(SECRET).toString('base64')}`, attributes: { 'db.password': SECRET, note: `x ${SECRET}` } }],
			}),
		);
		opened.sqlite.run('PRAGMA foreign_keys = OFF');
		opened.sqlite.run(
			"INSERT INTO builds (id, org_id, project_id, git_source_id, status, ref, node_id, created_by, created_at) VALUES ('bld_redact', ?, ?, 'gs_1', 'building', 'main', ?, 'user_1', ?)",
			[target.orgId, target.id, target.nodeId, clock],
		);
		opened.sqlite.run('PRAGMA foreign_keys = ON');
		expect(core.logs.appendBuild(target.nodeId, 'bld_redact', { stream: 'stdout', lines: [`echo ${SECRET}`] })).toBe(true);
		expect(opened.sqlite.query<{ log: string }, []>("SELECT log FROM builds WHERE id = 'bld_redact'").get()?.log).toBe('echo [REDACTED:known_secret]\n');

		const everywhere = opened.sqlite
			.query<{ n: number }, [string, string, string, string]>(
				`SELECT (SELECT COUNT(*) FROM log_events WHERE message LIKE ?)
				      + (SELECT COUNT(*) FROM log_records WHERE body LIKE ? OR attributes LIKE ?)
				      + (SELECT COUNT(*) FROM builds WHERE log LIKE ?) AS n`,
			)
			.get(`%${SECRET}%`, `%${SECRET}%`, `%${SECRET}%`, `%${SECRET}%`)?.n;
		expect(everywhere).toBe(0);
		expect(stored(target)).toContain('connecting with [REDACTED:known_secret]');
		// env-type values are configuration, not secrets.
		expect(stored(target)).toContain('mode production-mode-on');
		const record = opened.sqlite.query<{ body: string; attributes: string }, [string]>("SELECT body, attributes FROM log_records WHERE scope_id = ? AND source = 'otlp'").get(target.id);
		expect(record?.body).toBe('otlp [REDACTED:known_secret]');
		expect(JSON.parse(record!.attributes)).toEqual({ 'db.password': '[REDACTED:known_secret]', note: 'x [REDACTED:known_secret]' });
	});

	test('the fingerprint key is HKDF of the master key: stable, and never the key itself', () => {
		const key = deriveLogFingerprintKey(masterKey);
		expect(key).toHaveLength(32);
		expect(Buffer.from(key).equals(Buffer.from(deriveLogFingerprintKey(masterKey)))).toBe(true);
		expect(Buffer.from(key).equals(Buffer.from(masterKey))).toBe(false);
		expect(Buffer.from(key).equals(Buffer.from(deriveLogFingerprintKey(new Uint8Array(32).fill(8))))).toBe(false);
	});
});
