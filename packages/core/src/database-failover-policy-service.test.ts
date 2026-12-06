import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * Arming, disarming and drills (W11-SPEC §3/§12): every refusal is a named contract, the write is
 * audited, and a drill records a real promotion measurement instead of a fake pass.
 */
const dir = mkdtempSync(join(tmpdir(), 'yoal-w4-policy-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-21T10:00:00Z');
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
		features: { ...DEFAULT_FEATURES },
	},
});
const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, 'data').token, name: 'data' });
opened.sqlite.run('UPDATE nodes SET capabilities_json = ?, status = ?, zone = ? WHERE id = ?', ['["db-member","db-member-self-fencing"]', 'online', 'a', node.nodeId]);
const database = core.databases.create(principal, { name: 'main', placement: node.nodeId });
const drillTarget = core.databases.create(principal, { name: 'drill-copy', placement: node.nodeId });
const extraNodes: string[] = [];
let sequence = 0;

function feature(name: keyof typeof DEFAULT_FEATURES, value: boolean): void {
	(core.ctx.config.features as Record<string, boolean>)[name] = value;
}

function reset(): void {
	opened.sqlite.run('DELETE FROM database_failover_drills');
	opened.sqlite.run('DELETE FROM database_failovers');
	opened.sqlite.run('DELETE FROM database_replicas');
	opened.sqlite.run('DELETE FROM audit_log');
	for (const id of extraNodes) opened.sqlite.run('DELETE FROM nodes WHERE id = ?', [id]);
	extraNodes.length = 0;
	opened.sqlite.run('UPDATE nodes SET capabilities_json = ?, status = ?, zone = ? WHERE id = ?', ['["db-member","db-member-self-fencing"]', 'online', 'a', node.nodeId]);
	for (const id of [database.id, drillTarget.id])
		opened.sqlite.run(
			`UPDATE databases SET engine_name = 'postgres', durability = 'async', durability_effective = 'async',
			 accept_data_loss = 0, failover_mode = 'manual', sync_state = 'steady', last_failover_drill_at = NULL,
			 failover_evidence_json = '{}', auto_armed_at = NULL, sync_lease_etag = NULL, sync_lease_expires_at = NULL
			 WHERE id = ?`,
			[id],
		);
	(core.ctx as { arbiter: unknown }).arbiter = null;
	feature('DB_AUTO_PROMOTE', false);
	feature('SYNC_REPLICA', false);
	clock = Date.parse('2026-11-21T10:00:00Z');
}

function addDataNode(zone = 'a'): string {
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(principal, `data-${++sequence}`).token, name: `data-${sequence}` });
	opened.sqlite.run('UPDATE nodes SET zone = ?, status = ?, capabilities_json = ? WHERE id = ?', [
		zone,
		'online',
		'["db-member","database-replicas","db-member-self-fencing"]',
		joined.nodeId,
	]);
	extraNodes.push(joined.nodeId);
	return joined.nodeId;
}

function addReplica(nodeId: string, status = 'streaming', replayLsn = '0/100'): string {
	const id = `dbr_${++sequence}`;
	opened.sqlite.run(
		`INSERT INTO database_replicas (id, database_id, node_id, status, slot, primary_generation, replay_lsn, reported_at, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, 0, ?, ?, 1, 1)`,
		[id, database.id, nodeId, status, `slot_${sequence}`, replayLsn, clock],
	);
	return id;
}

function addDrill(overrides: Partial<{ status: string; finishedAt: number | null; timeToWritableMs: number | null; lostCommits: number | null; arbiterTested: number }> = {}): string {
	const id = `drl_${++sequence}`;
	const drill = {
		status: 'passed',
		finishedAt: clock,
		timeToWritableMs: 21_000,
		lostCommits: 0,
		arbiterTested: 1,
		...overrides,
	};
	opened.sqlite.run(
		`INSERT INTO database_failover_drills
		 (id, database_id, drill_database_id, status, durability, started_at, finished_at, time_to_writable_ms,
		  lost_commits, generation, arbiter_tested, arbiter_tested_at, created_by, created_at)
		 VALUES (?, ?, 'db_disposable', ?, 'async', ?, ?, ?, ?, 0, ?, ?, 'user_1', 1)`,
		[id, database.id, drill.status, clock - 1_000, drill.finishedAt, drill.timeToWritableMs, drill.lostCommits, drill.arbiterTested, drill.arbiterTested === 1 ? clock : null],
	);
	return id;
}

function eligibleAsync(): void {
	addDataNode('a');
	addDataNode('b');
	addReplica(extraNodes[0]!, 'streaming');
	opened.sqlite.run("UPDATE databases SET durability = 'async', durability_effective = 'async' WHERE id = ?", [database.id]);
	addDrill();
	feature('DB_AUTO_PROMOTE', true);
}

function auditActions(): string[] {
	return opened.sqlite
		.query<{ action: string }, []>('SELECT action FROM audit_log ORDER BY rowid')
		.all()
		.map((row) => row.action);
}

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('arming', () => {
	beforeEach(reset);

	test('refuses every unmet gate and names them all', async () => {
		feature('DB_AUTO_PROMOTE', true);
		await expect(core.failoverPolicies.arm(principal, 'main', { confirm: true, acceptDataLoss: true })).rejects.toMatchObject({
			code: 'conflict',
			message: expect.stringContaining('zones'),
		});
		expect(core.failoverPolicies.view(principal, 'main').failoverMode).toBe('manual');
	});

	test('an async database needs the operator acknowledgement', async () => {
		eligibleAsync();
		await expect(core.failoverPolicies.arm(principal, 'main', { confirm: true, acceptDataLoss: false })).rejects.toMatchObject({
			code: 'conflict',
			message: expect.stringContaining('acceptDataLoss'),
		});
		const armed = await core.failoverPolicies.arm(principal, 'main', { confirm: true, acceptDataLoss: true });
		expect(armed).toMatchObject({ failoverMode: 'auto', acceptDataLoss: true });
		expect(armed.armedEvidence).not.toBeNull();
		expect(auditActions()).toContain('database.failover.arm');
	});
});
