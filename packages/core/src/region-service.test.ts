import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, nodeCapabilities, type Heartbeat, type RegionPromotionPlan, type RegionPromotionView } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { CoreError } from './errors.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import { RegionService } from './region-service.ts';

/**
 * W13 exit criteria with fake nodes in two regions (HA-PLAN H26): uksouth (a1 edge, a2) and ukwest
 * (b1, b2). The control plane runs the real W10 database path; the W9 control-plane promote is a
 * fake with the same contract (a CAS at the expected epoch, refused while the lease is live unless
 * break glass), counted so a resumed run can prove it never promotes twice.
 */
const dir = mkdtempSync(join(tmpdir(), 'yoal-regions-'));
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
		features: { ...DEFAULT_FEATURES, REGIONS: true, SYNC_REPLICA: true, INGRESS_SET: true, MULTI_NODE_REPLICAS: true },
		now: () => clock,
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
type Joined = { nodeId: string; token: string };
const joinNode = (name: string, address: string, zone: string, region: string): Joined => {
	const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, name).token, name });
	core.nodes.update(admin, node.nodeId, { sliceMemoryMb: 8192 });
	opened.sqlite.run('UPDATE nodes SET private_address = ?, zone = ?, region = ?, roles_json = ? WHERE id = ?', [
		address,
		zone,
		region,
		JSON.stringify(['ingress', 'compute', 'data']),
		node.nodeId,
	]);
	return node;
};
const a1 = joinNode('a1', '10.47.1.1', 'uks-1', 'uksouth');
const a2 = joinNode('a2', '10.47.1.2', 'uks-2', 'uksouth');
const b1 = joinNode('b1', '10.47.2.1', 'ukw-1', 'ukwest');
const b2 = joinNode('b2', '10.47.2.2', 'ukw-2', 'ukwest');
const fingerprint = (node: Joined) => node.nodeId.replace(/[^a-f0-9]/g, '').padEnd(64, 'a').slice(0, 64);
function beat(node: Joined): void {
	core.nodes.heartbeat(node.token, {
		nodeId: node.nodeId,
		agentVersion: '0.1.0',
		actualStateVersion: core.nodes.stateVersion(),
		status: 'online',
		caddyOk: true,
		releases: [],
		capabilities: [...nodeCapabilities],
		nodeCertificate: { certPem: 'pem', fingerprint: fingerprint(node), expiresAt: new Date(clock + 86_400_000).toISOString() },
	} as Heartbeat);
}
for (const node of [a1, a2, b1, b2]) beat(node);

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** The W9 contract, faked: a CAS at `expected`, refused while another holder's lease is live. */
class FakeControlPlane {
	epoch = 5;
	holder: string = a1.nodeId;
	leaseExpiresAt = clock - 60_000;
	promotions = 0;
	constructor(readonly nodeId: string) {}
	enabled() {
		return true;
	}
	snapshot() {
		return { role: this.holder === this.nodeId ? 'primary' : 'standby', lease: { holderNodeId: this.holder, expiresAt: this.leaseExpiresAt } } as never;
	}
	async highestEpoch() {
		return this.epoch;
	}
	lease() {
		return { epoch: this.epoch, holderNodeId: this.holder, holderVersion: '0.1.0', expiresAt: new Date(this.leaseExpiresAt).toISOString() };
	}
	mayActAsPrimary() {
		return this.holder === this.nodeId;
	}
	async promote(_principal: unknown, expected?: number, options: { breakGlass?: boolean } = {}) {
		if (expected !== undefined && expected !== this.epoch) throw new CoreError('conflict', `the lease is at epoch ${this.epoch}, not ${expected}`, 409);
		if (this.holder === this.nodeId) return [];
		if (this.leaseExpiresAt > clock && !options.breakGlass) throw new CoreError('conflict', 'Promotion refused: the lease has not expired', 409);
		this.promotions += 1;
		this.epoch += 1;
		this.holder = this.nodeId;
		return [];
	}
}

let control: FakeControlPlane;
let runner: RegionService;
const service = (fake: FakeControlPlane, runnerId: string) =>
	new RegionService({ ...core.ctx, controlPlane: fake as unknown as CoreContext['controlPlane'] }, { runnerId });

/** What the W10 node protocol does once the replica's node has promoted and re-pointed. */
function completeFailover(databaseId: string): void {
	const row = opened.sqlite
		.query<{ id: string; to_node_id: string; generation: number }, [string]>(
			"SELECT id, to_node_id, generation FROM database_failovers WHERE database_id = ? AND status IN ('pending', 'promoting') ORDER BY started_at DESC",
		)
		.get(databaseId)!;
	opened.sqlite.run("UPDATE database_failovers SET status = 'completed', finished_at = ? WHERE id = ?", [clock, row.id]);
	opened.sqlite.run('UPDATE databases SET node_id = ?, primary_generation = ? WHERE id = ?', [row.to_node_id, row.generation, databaseId]);
}

const ids = (name: string) => opened.sqlite.query<{ id: string }, [string]>('SELECT id FROM databases WHERE name = ?').get(name)!.id;
const failovers = (databaseId: string) =>
	opened.sqlite.query<{ n: number }, [string]>('SELECT count(*) AS n FROM database_failovers WHERE database_id = ?').get(databaseId)!.n;

beforeEach(() => {
	opened.sqlite.run('DELETE FROM region_promotion_steps');
	opened.sqlite.run('DELETE FROM region_promotions');
	opened.sqlite.run('DELETE FROM database_failovers');
	opened.sqlite.run('DELETE FROM database_replicas');
	opened.sqlite.run('DELETE FROM database_attachments');
	opened.sqlite.run('DELETE FROM databases');
	opened.sqlite.run("UPDATE nodes SET status = 'online'");
	control = new FakeControlPlane(b1.nodeId);
	runner = service(control, 'runner-b1');
});

function setupFleet(): { orders: string; ledger: string } {
	core.databases.create(admin, { name: 'orders', placement: a1.nodeId, standbyRegion: 'ukwest' });
	core.databases.create(admin, { name: 'ledger', placement: a2.nodeId });
	const ledgerReplica = core.databaseReplicas.add(admin, 'ledger', { node: b2.nodeId });
	expect(ledgerReplica.nodeId).toBe(b2.nodeId);
	opened.sqlite.run("UPDATE database_replicas SET status = 'streaming', replay_lsn = '0/5000000', lag_seconds = 4, lag_bytes = 4096, reported_at = ?", [clock]);
	return { orders: ids('orders'), ledger: ids('ledger') };
}

describe('yoal ha region promote', () => {
	test('refused without the typed confirmation, on a stale plan, and while the old region holds its lease', async () => {
		setupFleet();
		const plan = (await runner.promote(admin, 'ukwest', {})) as RegionPromotionPlan;
		const confirm = { confirm: 'ukwest', planHash: plan.planHash, acceptDataLoss: true, reason: 'uksouth is down' };
		await expect(runner.promote(admin, 'ukwest', { confirm: 'ukwest' })).rejects.toThrow();
		await expect(runner.promote(admin, 'ukwest', { ...confirm, acceptDataLoss: false })).rejects.toThrow();
		await expect(runner.promote(admin, 'ukwest', { ...confirm, planHash: 'f'.repeat(64) })).rejects.toMatchObject({ status: 412 });
		// MCP never runs it, and neither does a non-admin.
		await expect(runner.promote({ ...admin, kind: 'mcp' }, 'ukwest', confirm)).rejects.toMatchObject({ status: 403 });
		await expect(runner.promote(buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' }), 'ukwest', confirm)).rejects.toMatchObject({ status: 403 });
		// The old region's control-plane lease is still valid.
		control.leaseExpiresAt = clock + 20_000;
		await expect(runner.promote(admin, 'ukwest', confirm)).rejects.toThrow(/still holds a valid lease: the control-plane lease is held by a1/);
		expect(control.promotions).toBe(0);
		expect(opened.sqlite.query('SELECT count(*) AS n FROM region_promotions').get()).toEqual({ n: 0 });
		// Break glass is explicit and audited.
		const view = (await runner.promote(admin, 'ukwest', { ...confirm, breakGlass: true })) as RegionPromotionView;
		expect(view.steps[0]).toMatchObject({ kind: 'control-plane', status: 'done', fencedGeneration: 6 });
		const audit = opened.sqlite.query<{ args_json: string }, []>("SELECT args_json FROM audit_log WHERE action = 'ha.region.promote'").get();
		expect(JSON.parse(audit!.args_json)).toMatchObject({ breakGlass: true, toRegion: 'ukwest' });
	});

	test('a crash mid-promotion resumes on another runner without repeating a completed step', async () => {
		const { orders, ledger } = setupFleet();
		const plan = (await runner.promote(admin, 'ukwest', {})) as RegionPromotionPlan;
		await runner.promote(admin, 'ukwest', { confirm: 'ukwest', planHash: plan.planHash, acceptDataLoss: true, reason: 'drill' });
		// Runner b1 "crashes" here: it holds the lease, the orders promotion is in flight.
		const other = service(control, 'runner-b2');
		await other.tick();
		expect(opened.sqlite.query<{ runner_id: string; attempt: number }, []>('SELECT runner_id, attempt FROM region_promotions').get()).toEqual({ runner_id: 'runner-b1', attempt: 1 });
		clock += 61_000;
		await other.tick();
		expect(opened.sqlite.query<{ runner_id: string; attempt: number }, []>('SELECT runner_id, attempt FROM region_promotions').get()).toEqual({ runner_id: 'runner-b2', attempt: 2 });
		// The in-flight promotion is the step's own: never started twice.
		expect(failovers(orders)).toBe(1);
		completeFailover(orders);
		await other.tick();
		completeFailover(ledger);
		await other.tick();
		expect(control.promotions).toBe(1);
		expect(failovers(orders)).toBe(1);
		expect(failovers(ledger)).toBe(1);
		expect(core.regions.view(admin).recent[0]!.stage).toBe('completed');
	});
});
