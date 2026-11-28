import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, nodeCapabilities, type DatabaseReplicationSlotStatus, type Heartbeat } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { DRAIN_REPLICA_CONCURRENCY } from './node-drain.ts';

/**
 * Node drain, database half (D271): a drain replaces each read replica on the node with one on
 * another node and removes the old one once the new one streams; a primary switches over to a
 * streaming replica elsewhere; what cannot move is listed with why.
 */

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
type JoinedNode = { nodeId: string; token: string };
const dirs: string[] = [];
afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A fresh fleet: an edge without an overlay address and three data nodes. */
function fleet() {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-node-drain-'));
	dirs.push(dir);
	const opened = createDb({ path: ':memory:' });
	const clock = { now: Date.parse('2026-11-28T10:00:00Z') };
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
			now: () => clock.now,
			features: { ...DEFAULT_FEATURES, SYNC_REPLICA: true },
		},
	});
	const joinNode = (name: string, address: string | null): JoinedNode => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, name).token, name });
		core.nodes.update(owner, node.nodeId, { sliceMemoryMb: 8192 });
		if (address) opened.sqlite.run('UPDATE nodes SET private_address = ? WHERE id = ?', [address, node.nodeId]);
		return node;
	};
	const edge = joinNode('edge', null);
	const alpha = joinNode('alpha', '10.47.1.2');
	const beta = joinNode('beta', '10.47.1.3');
	const gamma = joinNode('gamma', '10.47.1.4');
	const fingerprint = (node: JoinedNode) => node.nodeId.replace(/[^a-f0-9]/g, '').padEnd(64, 'a').slice(0, 64);
	const beat = (node: JoinedNode, extra: Partial<Heartbeat> = {}): void => {
		core.nodes.heartbeat(node.token, {
			nodeId: node.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: core.nodes.stateVersion(),
			status: 'online',
			caddyOk: true,
			releases: [],
			capabilities: [...nodeCapabilities],
			nodeCertificate: { certPem: 'pem', fingerprint: fingerprint(node), expiresAt: new Date(clock.now + 86_400_000).toISOString() },
			...extra,
		});
	};
	const beatAll = () => {
		for (const node of [edge, alpha, beta, gamma]) beat(node);
	};
	beatAll();

	/** The primary's node reports every replica slot of the database as streaming. */
	const streamAll = (primaryNode: JoinedNode, databaseId: string): void => {
		const task = core.databaseReplicas.replicationTasksForNode(primaryNode.nodeId).find((item) => item.databaseId === databaseId);
		if (!task) return;
		const slots: DatabaseReplicationSlotStatus[] = task.slots.map((slot) => ({
			slot,
			active: true,
			walStatus: 'reserved',
			state: 'streaming',
			sentLsn: '0/3000148',
			replayLsn: '0/3000148',
			lagBytes: 0,
			lagSeconds: 0,
			syncState: 'async',
		}));
		beat(primaryNode, {
			databaseReplication: [{ databaseId, appliedVersion: task.version, error: null, slots, sampledAt: new Date(clock.now).toISOString() }],
		});
	};
	const replicaRows = (databaseId: string) =>
		opened.sqlite
			.query<{ id: string; node_id: string; status: string; replaces_id: string | null; removing_at: number | null }, [string]>(
				'SELECT id, node_id, status, replaces_id, removing_at FROM database_replicas WHERE database_id = ? ORDER BY created_at, id',
			)
			.all(databaseId);
	const tick = async (): Promise<void> => {
		clock.now += 5_000;
		beatAll();
		await core.failover.tick();
	};
	return { core, sqlite: opened.sqlite, alpha, beta, gamma, streamAll, replicaRows, tick };
}

describe('draining a node with database replicas', () => {
	test('a read replica is replaced on another node, and the old one goes once the new one streams', async () => {
		const { core, sqlite, alpha, beta, gamma, streamAll, replicaRows, tick } = fleet();
		const db = core.databases.create(owner, { name: 'orders', placement: alpha.nodeId });
		const first = core.databaseReplicas.add(owner, 'orders', { node: beta.nodeId });
		streamAll(alpha, db.id);
		expect(replicaRows(db.id)[0]).toMatchObject({ id: first.id, status: 'streaming' });

		core.nodes.setDraining(owner, beta.nodeId, true);
		expect(core.nodes.drainReport(owner, beta.nodeId).items).toEqual([
			{ kind: 'database-replica', name: 'orders', state: 'waiting', detail: expect.stringContaining('replacement replica') },
		]);

		await tick();
		const [old, replacement] = replicaRows(db.id);
		expect(old).toMatchObject({ id: first.id, node_id: beta.nodeId, removing_at: null });
		expect(replacement).toMatchObject({ node_id: gamma.nodeId, status: 'pending', replaces_id: first.id });
		expect(core.nodes.drainReport(owner, beta.nodeId).items).toEqual([
			{ kind: 'database-replica', name: 'orders', state: 'moving', detail: 'Copying to a new replica on gamma (pending).' },
		]);

		// Nothing more happens until the replacement streams.
		await tick();
		expect(replicaRows(db.id).filter((row) => row.removing_at === null)).toHaveLength(2);

		streamAll(alpha, db.id);
		await tick();
		const after = replicaRows(db.id);
		expect(after.find((row) => row.id === first.id)!.removing_at).not.toBeNull();
		expect(after.find((row) => row.id === replacement!.id)).toMatchObject({ status: 'streaming', removing_at: null });
		expect(core.nodes.drainReport(owner, beta.nodeId)).toMatchObject({ draining: true, clear: true, items: [] });

		const audit = sqlite
			.query<{ action: string; actor_id: string | null }, []>(
				"SELECT action, actor_id FROM audit_log WHERE action IN ('node.drain', 'database.replica.add', 'database.replica.remove') ORDER BY created_at, rowid",
			)
			.all();
		expect(audit.map((row) => row.action)).toEqual(['database.replica.add', 'node.drain', 'database.replica.add', 'database.replica.remove']);

	});

	test('a replacement is blocked, with the reason, when no other node can take it', async () => {
		const { core, alpha, beta, gamma, streamAll, replicaRows, tick } = fleet();
		const db = core.databases.create(owner, { name: 'ledger', placement: alpha.nodeId });
		core.databaseReplicas.add(owner, 'ledger', { node: beta.nodeId });
		core.databaseReplicas.add(owner, 'ledger', { node: gamma.nodeId });
		streamAll(alpha, db.id);

		core.nodes.setDraining(owner, gamma.nodeId, true);
		await tick();
		// alpha holds the primary, beta a replica, edge has no overlay address: nowhere to go.
		const [item] = core.nodes.drainReport(owner, gamma.nodeId).items;
		expect(item).toMatchObject({ kind: 'database-replica', name: 'ledger', state: 'blocked' });
		expect(item!.detail).toMatch(/No node can take a replica of "ledger"/);
		expect(replicaRows(db.id).filter((row) => row.removing_at === null)).toHaveLength(2);

	});

	test(`at most ${DRAIN_REPLICA_CONCURRENCY} replacements copy at once`, async () => {
		const { core, alpha, beta, tick } = fleet();
		const names = ['one', 'two', 'three'];
		for (const name of names) {
			core.databases.create(owner, { name, placement: alpha.nodeId });
			core.databaseReplicas.add(owner, name, { node: beta.nodeId });
		}
		core.nodes.setDraining(owner, beta.nodeId, true);
		await tick();
		const states = core.nodes
			.drainReport(owner, beta.nodeId)
			.items.filter((item) => names.includes(item.name))
			.map((item) => item.state);
		expect(states.filter((state) => state === 'moving')).toHaveLength(DRAIN_REPLICA_CONCURRENCY);
		expect(states.filter((state) => state === 'waiting')).toHaveLength(names.length - DRAIN_REPLICA_CONCURRENCY);
	});
});

describe('draining a node with a database primary', () => {
	test('a Postgres primary switches over to a streaming replica on another node', async () => {
		const { core, sqlite, alpha, gamma, streamAll, tick } = fleet();
		const db = core.databases.create(owner, { name: 'billing', placement: gamma.nodeId });
		const replica = core.databaseReplicas.add(owner, 'billing', { node: alpha.nodeId });
		streamAll(gamma, db.id);

		core.nodes.setDraining(owner, gamma.nodeId, true);
		const before = core.nodes.drainReport(owner, gamma.nodeId).items.find((item) => item.name === 'billing')!;
		expect(before).toEqual({ kind: 'database', name: 'billing', state: 'waiting', detail: 'Switching the primary over to the replica on alpha.' });

		await tick();
		const switchover = sqlite
			.query<{ kind: string; status: string; to_node_id: string; replica_id: string }, [string]>(
				'SELECT kind, status, to_node_id, replica_id FROM database_failovers WHERE database_id = ?',
			)
			.get(db.id);
		expect(switchover).toMatchObject({ kind: 'switchover', status: 'pending', to_node_id: alpha.nodeId, replica_id: replica.id });
		expect(core.nodes.drainReport(owner, gamma.nodeId).items.find((item) => item.name === 'billing')).toMatchObject({
			kind: 'database',
			state: 'moving',
			detail: 'Switching the primary over to alpha.',
		});
	});

	test('a primary with no replica elsewhere, and a non-Postgres one, are blocked with what to do', async () => {
		const { core, beta, tick } = fleet();
		core.databases.create(owner, { name: 'lonely', placement: beta.nodeId });
		core.databases.create(owner, { name: 'cache', engine: 'valkey', placement: beta.nodeId });
		core.nodes.setDraining(owner, beta.nodeId, true);
		await tick();
		const items = core.nodes.drainReport(owner, beta.nodeId).items;
		expect(items.find((item) => item.name === 'lonely')).toMatchObject({
			kind: 'database',
			state: 'blocked',
			detail: expect.stringContaining('No replica on another node'),
		});
		expect(items.find((item) => item.name === 'cache')).toMatchObject({
			kind: 'database',
			state: 'blocked',
			detail: expect.stringContaining('Only Postgres'),
		});
	});
});
