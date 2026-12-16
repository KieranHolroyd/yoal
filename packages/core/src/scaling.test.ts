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
 * Horizontal scaling (docs/SCALING.md): copies change without a deploy, a deploy reaches them one
 * at a time, and an autoscaling policy holds a measured signal near its target.
 */

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });
const stats = { diskUsedBytes: 1, diskTotalBytes: 100_000_000_000, diskFreeBytes: 90_000_000_000, uptimeSeconds: 1, load1: 0, certs: [] };
type Report = { id: string; status: WorkloadStatus; restarts: number; memoryBytes?: number; cpuNanos?: number };

function fleet(names: string[], sliceMb = 1024) {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-scaling-'));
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
			// The defaults a real install runs with, service endpoints included.
			features: DEFAULT_FEATURES,
		},
	});
	const node: Record<string, { id: string; token: string }> = {};
	for (const name of names) {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(principal, name).token, name });
		node[name] = { id: joined.nodeId, token: joined.token };
		opened.sqlite.run('UPDATE nodes SET public_address = ?, slice_memory_mb = ? WHERE id = ?', [`${name}.internal:8080`, sliceMb, joined.nodeId]);
	}
	const beat = (name: string, workloads: Report[] = [], actualStateVersion = core.projects.stateVersion()) =>
		core.nodes.heartbeat(node[name]!.token, {
			nodeId: node[name]!.id,
			agentVersion: '0.1.0',
			actualStateVersion,
			status: 'online',
			caddyOk: true,
			capabilities: [],
			stats,
			releases: [],
			workloads,
		});
	for (const name of names) beat(name);
	const project = (slug: string) => core.projects.requireRow(principal, slug);
	const deploy = (slug: string, content: string) =>
		core.uploads.deployInline(principal, project(slug), [file('index.js', content)], { promote: true });
	const app = async (slug: string, spec: Record<string, unknown> = {}) => {
		await core.projects.create(principal, { name: slug, slug, runtime: 'process', placement: 'auto', productionAccess: 'public', previewAccess: 'platform' });
		core.workloads.setSpec(principal, project(slug), {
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
		await deploy(slug, '1');
		return core.workloads.view(project(slug))!;
	};
	const nameOf = (id: string) => names.find((name) => node[name]!.id === id)!;
	const copies = (slug: string) =>
		opened.sqlite
			.query<{ id: string; index: number; nodeId: string; status: string; deploymentId: string | null; appliedVersion: number | null }, [string]>(
				`SELECT r.id, r.replica_index AS "index", r.node_id AS nodeId, r.status, r.deployment_id AS deploymentId, r.applied_version AS appliedVersion
				 FROM workload_replicas r JOIN projects p ON p.id = r.project_id WHERE p.slug = ? ORDER BY r.replica_index`,
			)
			.all(slug)
			.map((row) => ({ ...row, node: nameOf(row.nodeId) }));
	/** Every node reports each copy it should run as up, having converged to the current state. */
	const settle = async (slug: string) => {
		for (const name of names) {
			const desired = (await core.nodes.desiredState(node[name]!.token)).workloads.filter((entry) => entry.projectSlug === slug);
			beat(name, desired.map((entry) => ({ id: entry.id, status: 'running' as const, restarts: 0 })));
		}
	};
	const desired = async (name: string, slug: string) =>
		(await core.nodes.desiredState(node[name]!.token)).workloads.filter((entry) => entry.projectSlug === slug);
	const rollout = (slug: string) =>
		opened.sqlite
			.query<{ status: string | null; message: string | null }, [string]>(
				'SELECT w.rollout_status AS status, w.rollout_message AS message FROM workloads w JOIN projects p ON p.id = w.project_id WHERE p.slug = ?',
			)
			.get(slug)!;
	return { core, sqlite: opened.sqlite, clock, node, names, beat, app, deploy, project, copies, settle, desired, rollout, nameOf };
}

describe('rolling deploys', () => {
	const release = async (f: ReturnType<typeof fleet>, name: string) => (await f.desired(name, 'web'))[0]?.release;

	test('a new release reaches the copies one at a time, each confirmed before the next', async () => {
		const f = fleet(['edge', 'a', 'b']);
		await f.app('web');
		f.core.scaling.scale(principal, f.project('web'), { replicas: 3 });
		await f.settle('web');
		const old = await release(f, 'a');

		await f.deploy('web', '2');
		expect(f.rollout('web').status).toBe('rolling');
		// Nothing has restarted yet: every copy still runs the previous release.
		for (const name of f.names) expect(await release(f, name)).toBe(old);
		expect(f.core.scaling.view(principal, f.project('web')).rollout).toMatchObject({ status: 'rolling', updated: 0, total: 3 });

		await f.core.failover.tick();
		const first = f.copies('web').filter((copy) => copy.deploymentId === null);
		expect(first).toHaveLength(1);
		expect(first[0]).toMatchObject({ status: 'pending' });
		expect(await release(f, first[0]!.node)).not.toBe(old);

		// The node still reports its old unit as running: that must not let the rollout race ahead.
		const staleVersion = first[0]!.appliedVersion! - 1;
		f.beat(first[0]!.node, [{ id: (await f.desired(first[0]!.node, 'web'))[0]!.id, status: 'running', restarts: 0 }], staleVersion);
		await f.core.failover.tick();
		expect(f.copies('web').filter((copy) => copy.deploymentId === null)).toHaveLength(1);
		// And the copy being restarted is out of the ingress upstreams meanwhile.
		const edgeRoute = (await f.core.nodes.desiredState(f.node.edge!.token)).routes.find((route) => route.slug === 'web' && route.upstreams);
		expect(edgeRoute?.upstreams).toHaveLength(2);

		for (let step = 0; step < 4; step++) {
			await f.settle('web');
			await f.core.failover.tick();
		}
		expect(f.copies('web').every((copy) => copy.deploymentId === null && copy.status === 'running' && copy.appliedVersion === null)).toBe(true);
		expect(f.rollout('web').status).toBeNull();
		for (const name of f.names) expect(await release(f, name)).not.toBe(old);
	});
});

describe('automatic rollback', () => {
	const release = async (f: ReturnType<typeof fleet>, name: string) => (await f.desired(name, 'web'))[0]?.release;
	const production = (f: ReturnType<typeof fleet>) => f.core.projects.requireRow(principal, 'web').productionDeploymentId;

	test('a release that fails on its first copy is put back by itself, production pointer included', async () => {
		const f = fleet(['edge', 'a', 'b']);
		await f.app('web');
		f.core.scaling.scale(principal, f.project('web'), { replicas: 3 });
		await f.settle('web');
		const good = production(f);
		const old = await release(f, 'a');

		await f.deploy('web', '2');
		expect(production(f)).not.toBe(good);
		await f.core.failover.tick();
		const rolled = f.copies('web').find((copy) => copy.deploymentId === null)!;
		f.beat(rolled.node, [{ id: (await f.desired(rolled.node, 'web'))[0]!.id, status: 'failed', restarts: 5 }]);
		await f.core.failover.tick();

		expect(production(f)).toBe(good);
		const view = f.core.scaling.view(principal, f.project('web'));
		expect(view.lastRollback?.note).toContain('rolled back to its previous release automatically');
		expect(view.lastRollback?.note).toContain('kept serving on the previous release');
		// Only the one copy that was touched has anything to undo.
		expect(view.rollout).toMatchObject({ status: 'rolling', automatic: true, updated: 2, total: 3 });
		for (let step = 0; step < 3; step++) {
			await f.settle('web');
			await f.core.failover.tick();
		}
		expect(f.rollout('web').status).toBeNull();
		for (const name of f.names) expect(await release(f, name)).toBe(old);
		expect(f.copies('web').every((copy) => copy.status === 'running')).toBe(true);
	});
});

describe('placement refusals', () => {
	test('a set refused because another app holds its port on every node names that app, not "no node is online"', async () => {
		const f = fleet(['a', 'b', 'c']);
		await f.app('first', { replicas: 3, socketActivation: false });
		expect(f.copies('first')).toHaveLength(3);
		const refused = f.app('second', { replicas: 3, socketActivation: false });
		await expect(refused).rejects.toThrow('is already used by "first"');
		await expect(refused).rejects.not.toThrow('no node is online');
	});
});

describe('scale to zero for autoscaled process apps (D474)', () => {
	const policy = { enabled: true, min: 0, max: 3, metric: 'cpu', target: 70, scaleDownMinutes: 5 };

	test('a minimum of 0 needs idle stop, and keeps one copy that the node idle-stops', async () => {
		const f = fleet(['a', 'b', 'c']);
		await f.app('plain');
		expect(() => f.core.scaling.setPolicy(principal, f.project('plain'), policy)).toThrow(/needs idle stop/);

		await f.app('sleepy', { idleStopSeconds: 300 });
		f.core.scaling.setPolicy(principal, f.project('sleepy'), policy);
		expect(f.core.scaling.policy(principal, f.project('sleepy')).min).toBe(0);
		// One copy is the floor; desired state carries idle stop so the node can take it to zero.
		expect(f.core.workloads.view(f.project('sleepy'))!.replicas).toBe(1);
		const one = (await Promise.all(f.names.map((name) => f.desired(name, 'sleepy')))).flat();
		expect(one).toHaveLength(1);
		expect(one[0]!.idleStopSeconds).toBe(300);

		// Scaled up, the copies share no idle stop: it applies again once the app is back to one.
		f.core.scaling.scale(principal, f.project('sleepy'), { replicas: 2 });
		await f.settle('sleepy');
		const two = (await Promise.all(f.names.map((name) => f.desired(name, 'sleepy')))).flat();
		expect(two.length).toBeGreaterThanOrEqual(2);
		expect(two.every((entry) => entry.idleStopSeconds === undefined)).toBe(true);
	});

	test('containers cannot have a minimum of 0', async () => {
		const f = fleet(['a']);
		await f.core.projects.create(principal, { name: 'box', slug: 'box', runtime: 'container', placement: 'auto', productionAccess: 'public', previewAccess: 'platform' });
		f.core.workloads.setSpec(principal, f.project('box'), {
			runtime: 'container',
			image: 'nginx:1',
			port: 8080,
			memoryMb: 256,
			cpus: 1,
			healthPath: '/',
			env: {},
			secrets: [],
		});
		expect(() => f.core.scaling.setPolicy(principal, f.project('box'), { ...policy, max: 1 })).toThrow(/Containers cannot scale to zero/);
	});
});
