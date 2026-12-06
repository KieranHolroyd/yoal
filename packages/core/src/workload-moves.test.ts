import { describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, type WorkloadStatus } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/**
 * Multi-node foundations (docs/CLUSTERING.md §3.10, §8.2): every copy's node serves it, each node
 * is charged for what it runs, and a single-copy workload moves on drain, failover and rebalance.
 */

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });
const stats = { diskUsedBytes: 1, diskTotalBytes: 100_000_000_000, diskFreeBytes: 90_000_000_000, uptimeSeconds: 1, load1: 0, certs: [] };

function fleet(names: string[]) {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-moves-'));
	const opened = createDb({ path: ':memory:' });
	const clock = { now: Date.UTC(2026, 10, 14) };
	const core = createCore({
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
			features: { ...DEFAULT_FEATURES, MULTI_NODE_REPLICAS: true, SERVICE_ENDPOINTS: false },
		},
	});
	const node: Record<string, { id: string; token: string }> = {};
	for (const name of names) {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(principal, name).token, name });
		node[name] = { id: joined.nodeId, token: joined.token };
		opened.sqlite.run('UPDATE nodes SET public_address = ?, slice_memory_mb = 1024 WHERE id = ?', [`${name}.internal:8080`, joined.nodeId]);
	}
	const beat = (name: string, workloads: Array<{ id: string; status: WorkloadStatus; restarts: number }> = []) =>
		core.nodes.heartbeat(node[name]!.token, {
			nodeId: node[name]!.id,
			agentVersion: '0.1.0',
			actualStateVersion: 1,
			status: 'online',
			caddyOk: true,
			capabilities: [],
			stats,
			releases: [],
			workloads,
		});
	for (const name of names) beat(name);
	const app = async (slug: string, spec: Record<string, unknown> = {}) => {
		await core.projects.create(principal, {
			name: slug,
			slug,
			runtime: 'process',
			placement: 'auto',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		core.workloads.setSpec(principal, core.projects.requireRow(principal, slug), {
			runtime: 'process',
			command: ['bun', 'run', 'start'],
			port: 3000,
			memoryMb: 256,
			cpus: 1,
			healthPath: '/',
			socketActivation: true,
			env: {},
			secrets: [],
			...spec,
		});
		await core.uploads.deployInline(principal, core.projects.requireRow(principal, slug), [file('index.js', '1')], { promote: true });
		return core.workloads.view(core.projects.requireRow(principal, slug))!;
	};
	const workloadRow = (slug: string) =>
		opened.sqlite
			.query<{ id: string; nodeId: string; movingFrom: string | null; status: string; reason: string | null }, [string]>(
				`SELECT w.id, w.node_id AS nodeId, w.moving_from_node_id AS movingFrom, w.status, w.placement_reason AS reason
				 FROM workloads w JOIN projects p ON p.id = w.project_id WHERE p.slug = ?`,
			)
			.get(slug)!;
	const nameOf = (id: string) => names.find((name) => node[name]!.id === id)!;
	const desired = (name: string) => core.nodes.desiredState(node[name]!.token);
	const routeFor = async (name: string, slug: string) =>
		(await desired(name)).routes.find((route) => route.slug === slug && route.host.startsWith(`${slug}.`));
	const events = () =>
		opened.sqlite
			.query<{ status: string; reason: string; to_node_id: string | null }, []>(
				"SELECT status, reason, to_node_id FROM failover_events WHERE kind = 'replica' ORDER BY detected_at, rowid",
			)
			.all();
	return { core, sqlite: opened.sqlite, clock, node, beat, app, workloadRow, nameOf, desired, routeFor, events };
}

describe('single-copy moves', () => {
	test('a drain moves a single HTTP app with a surge: the old node serves until the new copy runs', async () => {
		const f = fleet(['edge', 'a', 'b']);
		const workload = await f.app('shop');
		const from = f.nameOf(workload.nodeId!);
		const to = from === 'a' ? 'b' : 'a';
		f.beat(from, [{ id: workload.id, status: 'running', restarts: 0 }]);
		f.core.nodes.setDraining(principal, f.node[from]!.id, true);

		expect((await f.core.failover.tick()).moved).toBe(1);
		const moving = f.workloadRow('shop');
		expect(moving).toMatchObject({ nodeId: f.node[to]!.id, movingFrom: f.node[from]!.id, status: 'pending', reason: 'drain' });

		// Both nodes run it; the ingress still dials the old one; the new one already has the release.
		expect((await f.desired(from)).workloads.map((entry) => entry.id)).toEqual([workload.id]);
		const arriving = await f.desired(to);
		expect(arriving.workloads.map((entry) => entry.id)).toEqual([workload.id]);
		expect(arriving.releases.length).toBe(1);
		expect((await f.routeFor('edge', 'shop'))?.upstream).toBe(`http://${from}.internal:8080`);

		// The old copy's reports no longer decide anything; the new copy's arrival flips the route.
		f.beat(from, [{ id: workload.id, status: 'running', restarts: 0 }]);
		expect(f.workloadRow('shop').movingFrom).toBe(f.node[from]!.id);
		f.beat(to, [{ id: workload.id, status: 'running', restarts: 0 }]);
		expect(f.workloadRow('shop')).toMatchObject({ nodeId: f.node[to]!.id, movingFrom: null, status: 'running' });
		expect((await f.routeFor('edge', 'shop'))?.upstream).toBe(`http://${to}.internal:8080`);
		expect((await f.desired(from)).workloads).toEqual([]);

		await f.core.failover.tick();
		expect(f.events().map((event) => event.status)).toEqual(['completed']);
	});

	test('a workload with data on its node is not moved, and the drain says why', async () => {
		const f = fleet(['edge', 'a', 'b']);
		const workload = await f.app('stateful', { data: { sizeMb: 64 } });
		const from = f.nameOf(workload.nodeId!);
		f.core.nodes.setDraining(principal, f.node[from]!.id, true);
		const report = await f.core.failover.tick();
		expect(report).toMatchObject({ moved: 0, blocked: 1 });
		expect(f.workloadRow('stateful').nodeId).toBe(f.node[from]!.id);
		expect(f.events()[0]!.reason).toContain('persistent data directory');
	});

	test('no lease when the fleet would restart the worker before its node has surely stopped it', async () => {
		const f = fleet(['edge', 'a', 'b']);
		f.sqlite.run('UPDATE nodes SET capabilities_json = ?', [JSON.stringify(['run-leases'])]);
		f.core.cluster.update(principal, { failover: { enabled: true }, scheduling: { workerRunLeases: true, runLeaseSeconds: 100 } });
		const worker = await f.app('cron', { ingress: 'none' });
		// 120 s of grace leaves no margin after a 100 s lease.
		expect((await f.desired(f.nameOf(worker.nodeId!))).workloads[0]?.runLease).toBeUndefined();
		// Nor for an HTTP app, which may run twice for a moment without harm.
		f.core.cluster.update(principal, { scheduling: { runLeaseSeconds: 60 } });
		const web = await f.app('web');
		expect((await f.desired(f.nameOf(web.nodeId!))).workloads.find((item) => item.id === web.id)?.runLease).toBeUndefined();
	});
});
