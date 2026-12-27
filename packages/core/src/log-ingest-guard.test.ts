import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, logSearchInputSchema, nodeLogBatchSchema, parseLogLine, runtimeLogBatchSchema, type FeatureFlags, type RuntimeLogBatch } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { enrichRecord } from './log-enrich.ts';
import { deriveLogFingerprintKey } from './log-ingest-guard.ts';
import { sqliteLogSource, unifiedRowToLogRecord, type UnifiedLogRow } from './log-store/sqlite-sources.ts';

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

	test('the other fields of a structured line are kept, redacted, and readable (D523)', async () => {
		const target = await app('structured-fields');
		await core.secrets.set(owner, { name: 'STRUCTURED_SECRET', value: SECRET, projectId: target.id });
		const line = {
			level: 50,
			time: clock,
			msg: 'the server could not start',
			code: 'EADDRINUSE',
			err: { message: 'listen EADDRINUSE', stack: `Error: listen\n    at ${SECRET} (index.js:1)`, port: 3000 },
			password: 'three word password',
			db: { passphrase: 'first line\nsecond line' },
			url: 'postgres://app:pw12345@db-1:5432/app',
			[SECRET]: 'a secret as a key',
		};
		// What an updated agent sends, and the same line from a sender that did not take it apart.
		const parsed = parseLogLine(JSON.stringify(line));
		core.logs.appendRuntime(target.nodeId, runtimeLogBatchSchema.parse({ workloadId: target.workloadId, lines: [{ ts: clock, level: 'error', message: parsed.message, attributes: parsed.attributes }] }));
		runtime(target, [JSON.stringify(line), 'level=error msg="no route" upstream=db-1:5432']);

		const { records } = await core.logExplorer.search(owner, logSearchInputSchema.parse({ scopes: [{ kind: 'project', id: target.id }], from: clock - 1_000, to: clock + 1_000 }));
		const structured = records.filter((record) => record.body === 'the server could not start');
		expect(structured).toHaveLength(2);
		for (const record of structured) {
			expect(record.severity).toBe('error');
			expect(record.attributes).toMatchObject({
				code: 'EADDRINUSE',
				'err.port': '3000',
				'err.message': 'listen EADDRINUSE',
				'err.stack': 'Error: listen\n    at [REDACTED:known_secret] (index.js:1)',
				password: '[REDACTED:credential]',
				'db.passphrase': '[REDACTED:credential]',
				url: 'postgres://app:[REDACTED:url_password]@db-1:5432/app',
				'[REDACTED:known_secret]': 'a secret as a key',
			});
			expect(record.attributes).not.toHaveProperty('msg');
		}
		expect(records.find((record) => record.body === 'no route')?.attributes).toMatchObject({ upstream: 'db-1:5432' });

		// The ClickHouse indexer reads the same rows: it keeps the fields, and its body is the message.
		const row = opened.sqlite.query<UnifiedLogRow, [string]>(`${sqliteLogSource('le')!.select} WHERE t.project_id = ? ORDER BY t.seq LIMIT 1`).get(target.id)!;
		const indexed = enrichRecord(unifiedRowToLogRecord(row), { rawBody: row.body });
		expect(indexed).toMatchObject({ body: 'the server could not start', attributes: { code: 'EADDRINUSE', 'err.port': '3000', password: '[REDACTED:credential]' } });

		const raw = opened.sqlite.query<{ text: string }, [string]>("SELECT message || coalesce(attributes, '') AS text FROM log_events WHERE project_id = ?").all(target.id);
		for (const { text } of raw) for (const secret of [SECRET, 'word password', 'second line', 'pw12345']) expect(text).not.toContain(secret);
	});

	test('a long value is cut only after redaction', async () => {
		const target = await app('long-fields');
		await core.secrets.set(owner, { name: 'LONG_SECRET', value: SECRET, projectId: target.id });
		runtime(target, [JSON.stringify({ msg: 'boom', note: `${'x '.repeat(2_045)}${SECRET}` })]);
		const row = opened.sqlite.query<{ attributes: string }, [string]>('SELECT attributes FROM log_events WHERE project_id = ?').get(target.id)!;
		expect((JSON.parse(row.attributes) as { note: string }).note).toHaveLength(4_096);
		expect(row.attributes).not.toContain(SECRET.slice(0, 4));
	});

	test('the fingerprint key is HKDF of the master key: stable, and never the key itself', () => {
		const key = deriveLogFingerprintKey(masterKey);
		expect(key).toHaveLength(32);
		expect(Buffer.from(key).equals(Buffer.from(deriveLogFingerprintKey(masterKey)))).toBe(true);
		expect(Buffer.from(key).equals(Buffer.from(masterKey))).toBe(false);
		expect(Buffer.from(key).equals(Buffer.from(deriveLogFingerprintKey(new Uint8Array(32).fill(8))))).toBe(false);
	});
});
