import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	DEFAULT_FEATURES,
	nodeCapabilities,
	type DatabaseReplicationSlotStatus,
	type Heartbeat,
} from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { MemoryConditionalStore } from './ha-lease.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-db-members-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-20T10:00:00Z');
const arbiter = new MemoryConditionalStore(() => clock);
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	arbiter,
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
		features: { ...DEFAULT_FEATURES, SYNC_REPLICA: true },
		now: () => clock,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
type JoinedNode = { nodeId: string; token: string };
const joinNode = (name: string, address: string | null, zone: string): JoinedNode => {
	const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, name).token, name });
	core.nodes.update(owner, node.nodeId, { sliceMemoryMb: 8192 });
	opened.sqlite.run('UPDATE nodes SET private_address = ?, zone = ? WHERE id = ?', [address, zone, node.nodeId]);
	return node;
};
const edge = joinNode('edge', null, 'a');
const primary = joinNode('primary', '10.47.1.2', 'a');
const second = joinNode('second', '10.47.1.3', 'b');
const third = joinNode('third', '10.47.1.4', 'c');
const fingerprint = (node: JoinedNode) => node.nodeId.replace(/[^a-f0-9]/g, '').padEnd(64, 'a').slice(0, 64);

function beat(node: JoinedNode, extra: Partial<Heartbeat> = {}): void {
	core.nodes.heartbeat(node.token, {
		nodeId: node.nodeId,
		agentVersion: '0.1.0',
		actualStateVersion: core.nodes.stateVersion(),
		status: 'online',
		caddyOk: true,
		releases: [],
		capabilities: [...nodeCapabilities],
		nodeCertificate: { certPem: 'pem', fingerprint: fingerprint(node), expiresAt: new Date(clock + 86_400_000).toISOString() },
		...extra,
	});
}
for (const node of [edge, primary, second, third]) beat(node);

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});
function database(name: string): { id: string; replicas: Array<{ id: string; nodeId: string; slot: string }> } {
	core.databases.create(owner, { name, placement: primary.nodeId });
	const row = opened.sqlite.query<{ id: string }, [string]>('SELECT id FROM databases WHERE name = ?').get(name)!;
	const first = core.databaseReplicas.add(owner, name, { node: second.nodeId });
	const other = core.databaseReplicas.add(owner, name, { node: third.nodeId });
	const replicas = [
		{ id: first.id, nodeId: first.nodeId, slot: first.slot! },
		{ id: other.id, nodeId: other.nodeId, slot: other.slot! },
	];
	return { id: row.id, replicas };
}

/** The primary reports both slots streaming at a fresh LSN. */
function reportSlots(databaseId: string, replicas: Array<{ slot: string }>, lsn = '0/3000148', extra: Partial<DatabaseReplicationSlotStatus> = {}) {
	const task = core.databaseReplicas.replicationTasksForNode(primary.nodeId).find((item) => item.databaseId === databaseId)!;
	const slots: DatabaseReplicationSlotStatus[] = replicas.map((replica) => ({
		slot: replica.slot,
		active: true,
		walStatus: 'reserved',
		state: 'streaming',
		sentLsn: lsn,
		replayLsn: lsn,
		lagBytes: 0,
		lagSeconds: 0,
		syncState: 'sync',
		...extra,
	}));
	beat(primary, {
		databaseReplication: [{ databaseId, appliedVersion: task.version, error: null, slots, sampledAt: new Date(clock).toISOString() }],
	});
	for (const replica of replicas)
		opened.sqlite.run('UPDATE database_replicas SET reported_at = ?, replay_lsn = ?, status = ? WHERE slot = ?', [clock, lsn, extra.state === 'streaming' || extra.state === undefined ? 'streaming' : 'stopped', replica.slot]);
}

describe('sync-set safety (W10 review blockers)', () => {
	const taskFor = (databaseId: string) => core.databaseMembers.syncTasksForNode(primary.nodeId).find((task) => task.databaseId === databaseId);

	test('a switchover requires If-Match and refuses a stale generation', async () => {
		const db = database('ifmatch');
		reportSlots(db.id, db.replicas);
		const target = db.replicas.find((replica) => replica.nodeId === second.nodeId)!;
		await expect(
			core.databaseMembers.switchover(owner, 'ifmatch', { replicaId: target.id, confirm: true }, { ifMatch: 9 }),
		).rejects.toThrow(/not 9/);
	});

	test('promotion refuses a node the lease does not name', async () => {
		const db = database('refusepromote');
		reportSlots(db.id, db.replicas);
		await core.databaseMembers.setDurability(owner, 'refusepromote', { durability: 'sync' });
		const task = taskFor(db.id)!;
		await core.databaseMembers.applySyncResults(primary.nodeId, [
			{ databaseId: db.id, version: task.version, step: 'set-sync', status: 'ok', lsn: '0/3000148', replayLsn: '0/3000148', targetSyncState: 'sync' },
		]);
		const syncMember = (await core.databaseMembers.status(owner, 'refusepromote')).sync[0]!;
		const other = db.replicas.find((replica) => replica.nodeId !== syncMember)!;
		await expect(
			core.databaseReplicas.promote(owner, 'refusepromote', other.id, { confirm: true }),
		).rejects.toThrow(/synchronous set/);
		// acceptDataLoss is the explicit manual override; it still may not race an open change.
		await expect(
			core.databaseReplicas.promote(owner, 'refusepromote', other.id, { confirm: true, acceptDataLoss: true }),
		).resolves.toBeDefined();
	});

	test('a successful promotion that races a change is promoted-but-not-repointed, never resumed', async () => {
		const db = database('racedpromote');
		reportSlots(db.id, db.replicas);
		const target = db.replicas[0]!;
		await core.databaseMembers.switchover(owner, 'racedpromote', { replicaId: target.id, confirm: true });
		const drain = core.databaseMembers.switchoverTasksForNode(primary.nodeId).find((item) => item.databaseId === db.id)!;
		await core.databaseMembers.applySwitchoverResults(primary.nodeId, [
			{ switchoverId: drain.switchoverId, version: drain.version, step: 'drain', status: 'ok', lsn: '0/3000148', replayLsn: '0/3000148' },
		]);
		// The promotion task was handed out before the change opened; the result races the change.
		const promotion = (await core.databaseReplicas.promotionsForNode(target.nodeId)).find((item) => item.databaseId === db.id)!;
		opened.sqlite.run("UPDATE databases SET sync_state = 'changing' WHERE id = ?", [db.id]);
		await core.databaseReplicas.applyPromotionResults(target.nodeId, [{ failoverId: promotion.failoverId, attempt: 0, status: 'ok', promoted: true, lsn: '0/3000148' }]);
		const resumed = core.databaseMembers.switchoverTasksForNode(primary.nodeId).find((item) => item.databaseId === db.id);
		expect(resumed).toBeUndefined();
		const view = core.databaseMembers.switchovers(owner, 'racedpromote')[0]!;
		expect(view.promoted).toBe(true);
		expect(view.message).toContain('not re-pointed');
	});
});

describe('planned switchover (W10)', () => {
	test('drain, LSN equality, promote, re-point, and a rewind task for the old primary', async () => {
		const db = database('billing');
		reportSlots(db.id, db.replicas);
		const target = db.replicas.find((replica) => replica.nodeId === second.nodeId)!;
		const view = await core.databaseMembers.switchover(owner, 'billing', { replicaId: target.id, confirm: true });
		expect(view).toMatchObject({ step: 'checkpoint', toNodeId: second.nodeId, generation: 1 });
		// The old primary keeps running while it drains: it must report its final LSN.
		const onPrimary = () => core.databases.desiredForNode(primary.nodeId).some((workload) => workload.id === db.id);
		expect(onPrimary()).toBe(true);

		// The old primary's node drains and reports its final LSN equal to the replica's replay.
		await core.databaseMembers.applySwitchoverResults(primary.nodeId, [
			{ switchoverId: 'x', step: 'drain', status: 'ok', lsn: '0/3000148', replayLsn: '0/3000148' },
		]);
		// Wrong id is ignored; use the real one from the desired state.
		const drains = core.databaseMembers.switchoverTasksForNode(primary.nodeId).filter((task) => task.databaseId === db.id);
		expect(drains).toHaveLength(1);
		expect(drains[0]!.step).toBe('drain');
		await core.databaseMembers.applySwitchoverResults(primary.nodeId, [
			{ switchoverId: drains[0]!.switchoverId, step: 'drain', status: 'ok', lsn: '0/3000148', replayLsn: '0/3000148' },
		]);
		const promoting = core.databaseMembers.switchovers(owner, 'billing')[0]!;
		expect(promoting.step).toBe('promote');
		expect(promoting.primaryLsn).toBe('0/3000148');
		// Drained and at LSN equality: now it is fenced while the replica promotes.
		expect(onPrimary()).toBe(false);

		// The replica's node promotes through the existing C7 task, then the re-point runs.
		const promotion = (await core.databaseReplicas.promotionsForNode(second.nodeId)).find((task) => task.databaseId === db.id)!;
		await core.databaseReplicas.applyPromotionResults(second.nodeId, [{ failoverId: promotion.failoverId, attempt: 0, status: 'ok', promoted: true, lsn: '0/3000148' }]);
		// The promoted database reports running on its new node, which completes the switchover.
		core.databaseReplicas.applyWorkloadReports(second.nodeId, [{ id: db.id, status: 'running', restarts: 0 }]);
		const moved = core.databases.get(owner, 'billing');
		expect(moved.nodeId).toBe(second.nodeId);
		expect(moved.primaryGeneration).toBe(1);
	});
});

describe('manual promotion of a crashed primary', () => {
	test('a promotion that accepted data loss is handed out although the dead holder\'s lease expired', async () => {
		const db = database('crashed-holder');
		reportSlots(db.id, db.replicas);
		// The primary held the lease, then its node died: no heartbeat, no renewal.
		await core.databaseMembers.onPromotion(db.id, primary.nodeId, 0);
		clock += 5 * 60_000;
		for (const node of [edge, second, third]) beat(node);
		opened.sqlite.run('UPDATE database_replicas SET reported_at = ? WHERE database_id = ?', [clock, db.id]);
		const target = db.replicas.find((replica) => replica.nodeId === second.nodeId)!;
		expect(await core.databaseMembers.promotionRefusal({ id: db.id, durability: 'async' }, second.nodeId)).toMatch(/expired/);

		await core.databaseReplicas.promote(owner, 'crashed-holder', target.id, { confirm: true, acceptDataLoss: true });
		const tasks = await core.databaseReplicas.promotionsForNode(second.nodeId);
		expect(tasks.some((task) => task.databaseId === db.id)).toBe(true);
		beat(primary);
	});
});
