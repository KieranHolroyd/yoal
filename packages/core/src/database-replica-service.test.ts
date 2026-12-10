import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	nodeCapabilities,
	type DatabaseReplicationSlotStatus,
	type Heartbeat,
} from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { DATABASE_FENCE_TIMEOUT_MS } from './database-replica-service.ts';
import { OFFLINE_AFTER_MS } from './nodes.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-db-replicas-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-07T10:00:00Z');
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
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
type JoinedNode = { nodeId: string; token: string };
const joinNode = (name: string, address: string | null): JoinedNode => {
	const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, name).token, name });
	core.nodes.update(owner, node.nodeId, { sliceMemoryMb: 8192 });
	if (address) opened.sqlite.run('UPDATE nodes SET private_address = ? WHERE id = ?', [address, node.nodeId]);
	return node;
};
const edge = joinNode('edge', null);
const primary = joinNode('primary', '10.47.1.2');
const second = joinNode('second', '10.47.1.3');
const third = joinNode('third', '10.47.1.4');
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

const slotSample = (slot: string, extra: Partial<DatabaseReplicationSlotStatus> = {}): DatabaseReplicationSlotStatus => ({
	slot,
	active: true,
	walStatus: 'reserved',
	state: 'streaming',
	sentLsn: '0/3000148',
	replayLsn: '0/3000148',
	lagBytes: 0,
	lagSeconds: 0,
	syncState: 'async',
	...extra,
});

/** The primary's node reports one sample for its database. */
function report(node: JoinedNode, databaseId: string, slots: DatabaseReplicationSlotStatus[] | null) {
	const task = (core.databaseReplicas.replicationTasksForNode(node.nodeId).find((item) => item.databaseId === databaseId))!;
	beat(node, {
		databaseReplication: [
			{ databaseId, appliedVersion: task.version, error: null, slots, sampledAt: new Date(clock).toISOString() },
		],
	});
	return task;
}

describe('promotion', () => {
	test('fence, promote, re-point, complete, then clean up and rebuild the others', async () => {
		const db = core.databases.create(owner, { name: 'ledger', placement: primary.nodeId });
		const target = core.databaseReplicas.add(owner, 'ledger', { node: second.nodeId });
		const other = core.databaseReplicas.add(owner, 'ledger', { node: third.nodeId });
		await expect(core.databaseReplicas.promote(owner, 'ledger', target.id, { confirm: true })).rejects.toThrow(/not streamed/);
		report(primary, db.id, [slotSample(target.slot!), slotSample(other.slot!)]);
		await expect(
			core.databaseReplicas.promote(owner, 'ledger', target.id, { confirm: true }, { ifMatch: 7 }),
		).rejects.toThrow(/generation 0/);

		// A stale report needs acceptDataLoss.
		clock += 5 * 60_000;
		for (const node of [edge, second, third]) beat(node);
		await expect(core.databaseReplicas.promote(owner, 'ledger', target.id, { confirm: true })).rejects.toThrow(/acceptDataLoss/);
		report(primary, db.id, [slotSample(target.slot!), slotSample(other.slot!)]);

		const started = await core.databaseReplicas.promote(owner, 'ledger', target.id, { confirm: true }, { ifMatch: 0 });
		expect(started).toMatchObject({ stage: 'fencing', fromNodeId: primary.nodeId, toNodeId: second.nodeId, generation: 1 });
		// Fenced: the primary left its node's desired state, and nothing is promoted yet.
		const fencedState = await core.nodes.desiredState(primary.token);
		expect(fencedState.workloads.some((item) => item.id === db.id)).toBe(false);
		expect(fencedState.databaseReplication.some((item) => item.databaseId === db.id)).toBe(false);
		expect(await core.databaseReplicas.promotionsForNode(second.nodeId)).toEqual([]);
		// The node still reports the primary running: not fenced yet.
		beat(primary, { workloads: [{ id: db.id, status: 'running', restarts: 0 }] });
		expect(core.databaseReplicas.failovers(owner, 'ledger')[0]!.stage).toBe('fencing');
		beat(primary, { workloads: [] });
		expect(core.databaseReplicas.failovers(owner, 'ledger')[0]!.stage).toBe('promoting');
		expect(await core.databaseReplicas.promotionsForNode(second.nodeId)).toEqual([
			{ failoverId: started.id, databaseId: db.id, replicaWorkloadId: target.workloadId, attempt: 0 },
		]);

		beat(second, { databaseReplicaPromotionResults: [{ failoverId: started.id, attempt: 0, status: 'ok', promoted: true, lsn: '0/4000000' }] });
		const moved = core.databases.get(owner, 'ledger');
		expect(moved.nodeId).toBe(second.nodeId);
		expect(moved.internalHost.process).toBe(`127.0.0.1:${target.hostPort}`);
		expect(core.databaseReplicas.failovers(owner, 'ledger')[0]!.stage).toBe('repointing');
		const afterState = await core.nodes.desiredState(second.token);
		expect(afterState.workloads.some((item) => item.id === db.id)).toBe(true);
		expect(afterState.workloads.some((item) => item.id === target.workloadId)).toBe(false);
		// The other replica streamed from the old timeline: it is rebuilt.
		const rows = core.databaseReplicas.list(owner, 'ledger');
		expect(rows).toEqual([expect.objectContaining({ id: other.id, removing: true })]);

		beat(second, { workloads: [{ id: db.id, status: 'running', restarts: 0 }] });
		expect(core.databaseReplicas.failovers(owner, 'ledger')[0]).toMatchObject({ stage: 'completed' });
		// Leftovers: the replica dir on the new node, the fenced primary on the old one.
		expect((await core.nodes.desiredState(second.token)).databasePurges).toContain(target.workloadId);
		expect((await core.nodes.desiredState(primary.token)).databasePurges).toContain(db.id);
		beat(primary, { purgedDatabases: [db.id] });
		expect((await core.nodes.desiredState(primary.token)).databasePurges).not.toContain(db.id);
		expect(core.databases.get(owner, 'ledger').nodeId).toBe(second.nodeId);

		// The third node purges the old copy; a fresh replica of the new primary replaces it.
		beat(third, { purgedDatabases: [other.workloadId] });
		const rebuilt = core.databaseReplicas.list(owner, 'ledger');
		expect(rebuilt).toEqual([expect.objectContaining({ nodeId: third.nodeId, status: 'pending', removing: false, primaryGeneration: 1 })]);
		expect(rebuilt[0]!.id).not.toBe(other.id);
		const link = (await core.nodes.desiredState(third.token)).databaseReplicaLinks.find((item) => item.databaseId === db.id)!;
		expect(link.upstream).toMatchObject({ kind: 'remote', nodeId: second.nodeId });
	});

	test('a failed promotion puts the old primary back; an unconfirmed fence times out', async () => {
		const db = core.databases.create(owner, { name: 'safe', placement: primary.nodeId });
		const replica = core.databaseReplicas.add(owner, 'safe', { node: third.nodeId });
		report(primary, db.id, [slotSample(replica.slot!)]);
		const started = await core.databaseReplicas.promote(owner, 'safe', replica.id, { confirm: true });
		beat(primary, { workloads: [] });
		beat(third, { databaseReplicaPromotionResults: [{ failoverId: started.id, attempt: 0, status: 'failed', promoted: false, error: 'target exists' }] });
		expect(core.databaseReplicas.failovers(owner, 'safe')[0]).toMatchObject({ stage: 'failed', message: expect.stringContaining('target exists') });
		expect((await core.nodes.desiredState(primary.token)).workloads.some((item) => item.id === db.id)).toBe(true);
		expect(core.databaseReplicas.list(owner, 'safe')[0]!.status).toBe('failed');

		const again = core.databases.create(owner, { name: 'slow-fence', placement: primary.nodeId });
		const next = core.databaseReplicas.add(owner, 'slow-fence', { node: third.nodeId });
		report(primary, again.id, [slotSample(next.slot!)]);
		await core.databaseReplicas.promote(owner, 'slow-fence', next.id, { confirm: true });
		clock += DATABASE_FENCE_TIMEOUT_MS + 1;
		expect(core.databaseReplicas.tick()).toBe(1);
		expect(core.databaseReplicas.failovers(owner, 'slow-fence')[0]!.stage).toBe('failed');
		for (const node of [edge, primary, second, third]) beat(node);
	});

	test('a primary that crashed just before the promotion is fenced once its node goes silent, if data loss was accepted', async () => {
		const db = core.databases.create(owner, { name: 'crashed', placement: primary.nodeId });
		const replica = core.databaseReplicas.add(owner, 'crashed', { node: third.nodeId });
		report(primary, db.id, [slotSample(replica.slot!)]);
		const careful = core.databases.create(owner, { name: 'careful', placement: primary.nodeId });
		const carefulReplica = core.databaseReplicas.add(owner, 'careful', { node: third.nodeId });
		report(primary, careful.id, [slotSample(carefulReplica.slot!)]);
		// The node still looks online, so both promotions wait for it to confirm the fence.
		await core.databaseReplicas.promote(owner, 'crashed', replica.id, { confirm: true, acceptDataLoss: true });
		await core.databaseReplicas.promote(owner, 'careful', carefulReplica.id, { confirm: true });
		expect(core.databaseReplicas.failovers(owner, 'crashed')[0]!.stage).toBe('fencing');
		expect(core.databaseReplicas.tick()).toBe(0);

		// It never heartbeats again. The accepted one proceeds; the other still waits for its timeout.
		clock += OFFLINE_AFTER_MS + 1;
		for (const node of [edge, second, third]) beat(node);
		expect(core.databaseReplicas.tick()).toBe(1);
		expect(core.databaseReplicas.failovers(owner, 'crashed')[0]).toMatchObject({
			stage: 'promoting',
			message: expect.stringContaining('went silent'),
		});
		expect(core.databaseReplicas.failovers(owner, 'careful')[0]!.stage).toBe('fencing');
		expect((await core.nodes.desiredState(primary.token)).workloads.some((item) => item.id === db.id)).toBe(false);
		clock += DATABASE_FENCE_TIMEOUT_MS + 1;
		for (const node of [edge, second, third]) beat(node);
		expect(core.databaseReplicas.tick()).toBe(1);
		expect(core.databaseReplicas.failovers(owner, 'careful')[0]!.stage).toBe('failed');
		for (const node of [edge, primary, second, third]) beat(node);
	});
});
