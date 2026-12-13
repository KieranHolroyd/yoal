import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, KUBERNETES_CAPABILITY, KUBERNETES_USERNS_CAPABILITY, nodeCapabilities, type Heartbeat } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-k8s-components-'));
const opened = createDb({ path: ':memory:' });
const clock = { now: Date.parse('2026-12-13T12:00:00Z') };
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
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

type Row = { source_id: string; status: string; message: string | null; error: string | null; title: string };
const activities = (): Row[] =>
	opened.sqlite
		.query<Row, []>("SELECT source_id, status, message, error, title FROM activities WHERE source = 'kubernetes' ORDER BY created_at, rowid")
		.all();

describe('Kubernetes component requests as activities (D315)', () => {
	test('a request is queued, running once handed to the node, and finished by its result', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'kube-a').token, name: 'kube-a' });
		core.kubernetes.requestComponent(admin, node.nodeId, 'install');
		const [queued] = activities();
		expect(queued).toMatchObject({ status: 'queued', title: 'Install Kubernetes on kube-a' });

		const request = core.kubernetes.componentRequestForNode(node.nodeId)!;
		expect(request.id).toBe(queued!.source_id);
		expect(activities()[0]).toMatchObject({ status: 'running', message: 'Installing on the node…' });

		core.kubernetes.applyComponentResult(node.nodeId, { id: request.id, ok: true, message: null });
		expect(activities()[0]).toMatchObject({ status: 'succeeded', message: 'Installed.' });
		expect(core.kubernetes.componentRequestForNode(node.nodeId)).toBeNull();
	});

	test('a failed result fails it, and a newer request cancels an unanswered one', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'kube-b').token, name: 'kube-b' });
		core.kubernetes.requestComponent(admin, node.nodeId, 'install');
		const first = core.kubernetes.componentRequestForNode(node.nodeId)!;
		core.kubernetes.requestComponent(admin, node.nodeId, 'remove', true);
		const second = core.kubernetes.componentRequestForNode(node.nodeId)!;
		const byId = new Map(activities().map((row) => [row.source_id, row]));
		expect(byId.get(first.id)).toMatchObject({ status: 'cancelled', message: 'Replaced by a newer request.' });
		expect(byId.get(second.id)).toMatchObject({ status: 'running', title: 'Remove and purge Kubernetes on kube-b' });

		core.kubernetes.applyComponentResult(node.nodeId, { id: second.id, ok: false, message: 'k3s-uninstall failed' });
		expect(activities().find((row) => row.source_id === second.id)).toMatchObject({ status: 'failed', error: 'k3s-uninstall failed' });
	});
});

describe('component request timeout (D315)', () => {
	test('a request the node never answers fails its activity after 30 minutes, and a late result still lands', () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'kube-c').token, name: 'kube-c' });
		core.kubernetes.requestComponent(admin, node.nodeId, 'install');
		const request = core.kubernetes.componentRequestForNode(node.nodeId)!;
		const row = () => activities().find((item) => item.source_id === request.id)!;

		clock.now += 29 * 60_000;
		core.kubernetes.rolloutTick();
		expect(row().status).toBe('running');

		clock.now += 2 * 60_000;
		core.kubernetes.rolloutTick();
		expect(row()).toMatchObject({ status: 'failed', error: expect.stringContaining('did not answer within 30 min') });
		// A heartbeat handing it out again does not reopen it; the agent's late answer still counts.
		core.kubernetes.componentRequestForNode(node.nodeId);
		expect(row().status).toBe('failed');
		core.kubernetes.applyComponentResult(node.nodeId, { id: request.id, ok: true, message: null });
		expect(row()).toMatchObject({ status: 'succeeded', message: 'Installed.' });
	});
});

describe('cluster starts and restarts as activities (D315)', () => {
	const kdir = mkdtempSync(join(tmpdir(), 'yoal-k8s-clusters-'));
	const kdb = createDb({ path: ':memory:' });
	const kclock = { now: Date.parse('2026-12-13T12:00:00Z') };
	const kcore: Core = createCore({
		db: kdb.db,
		sqlite: kdb.sqlite,
		version: '0.1.0',
		config: {
			dataDir: kdir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(kdir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => kclock.now,
			features: { ...DEFAULT_FEATURES, KUBERNETES: true },
		},
	});
	afterAll(() => {
		kdb.sqlite.close();
		rmSync(kdir, { recursive: true, force: true });
	});
	const node = kcore.nodes.join({ token: kcore.nodes.createJoinToken(admin, 'kube').token, name: 'kube' });
	kcore.nodes.update(admin, node.nodeId, { sliceMemoryMb: 16_384 });
	const fingerprint = node.nodeId.replace(/[^a-f0-9]/g, '').padEnd(64, 'a').slice(0, 64);
	const beat = (extra: Partial<Heartbeat> = {}) =>
		kcore.nodes.heartbeat(node.token, {
			nodeId: node.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: kcore.nodes.stateVersion(),
			status: 'online',
			caddyOk: true,
			releases: [],
			capabilities: [...nodeCapabilities, KUBERNETES_CAPABILITY, KUBERNETES_USERNS_CAPABILITY],
			nodeCertificate: { certPem: 'pem', fingerprint, expiresAt: new Date(kclock.now + 86_400_000).toISOString() },
			...extra,
		});
	beat();
	const rows = (): Row[] =>
		kdb.sqlite
			.query<Row, []>("SELECT source_id, status, message, error, title FROM activities WHERE source = 'kubernetes' ORDER BY created_at, rowid")
			.all();
	const machines = (clusterId: string) =>
		kdb.sqlite.query<{ id: string }, [string]>('SELECT id FROM k8s_machines WHERE cluster_id = ? AND removed_at IS NULL ORDER BY ordinal').all(clusterId);
	const report = (clusterId: string, status: 'running' | 'starting' | 'failed') =>
		kcore.kubernetes.applyHeartbeat(
			node.nodeId,
			machines(clusterId).map((machine) => ({ id: machine.id, status, restarts: 0 })),
		);

	test('a create runs until the server machine runs', () => {
		const cluster = kcore.kubernetes.create(admin, { name: 'demo', placement: node.nodeId });
		expect(rows()).toEqual([
			expect.objectContaining({ status: 'running', title: 'Create Kubernetes cluster demo', message: 'Starting machines…' }),
		]);
		report(cluster.id, 'running');
		expect(rows()[0]).toMatchObject({ status: 'succeeded', message: 'demo is running.' });
	});

	test('a restart finishes once every machine fetched its new activation and reported running', () => {
		const cluster = kcore.kubernetes.get(admin, 'demo');
		kclock.now += 1_000;
		kcore.kubernetes.restart(admin, 'demo');
		const restart = () => rows().find((row) => row.source_id.startsWith(`${cluster.id}:restart:`))!;
		expect(restart()).toMatchObject({ status: 'running', title: 'Restart Kubernetes cluster demo' });
		// A report before the machine picked up its new activation is the old process: it does not count.
		report(cluster.id, 'running');
		expect(restart().status).toBe('running');
		for (const machine of machines(cluster.id)) kcore.kubernetes.activation(node.nodeId, machine.id);
		expect(restart()).toMatchObject({ status: 'running', message: 'Restarting machines…' });
		report(cluster.id, 'starting');
		expect(restart().status).toBe('running');
		report(cluster.id, 'running');
		expect(restart()).toMatchObject({ status: 'succeeded', message: 'demo restarted; every machine is running.' });
	});

	test('a restart whose machines never come back fails after 20 minutes', () => {
		const cluster = kcore.kubernetes.get(admin, 'demo');
		kclock.now += 1_000;
		kcore.kubernetes.restart(admin, 'demo');
		const restart = () => rows().filter((row) => row.source_id.startsWith(`${cluster.id}:restart:`)).at(-1)!;
		kclock.now += 21 * 60_000;
		beat();
		kcore.kubernetes.rolloutTick();
		expect(restart()).toMatchObject({ status: 'failed', error: expect.stringContaining('within 20 min') });
	});
});
