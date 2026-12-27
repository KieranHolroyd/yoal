import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	CONTAINER_GATEWAY_ADDRESS,
	DEFAULT_FEATURES,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	databaseAlias,
	nodeCapabilities,
	orgNetworkName,
	type DesiredState,
	type FeatureFlags,
	type Heartbeat,
} from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * The endpoint gateway together with per-organisation networks (D522). A container on
 * `yoal-org-<id>` cannot reach `CONTAINER_GATEWAY_ADDRESS`, so with both flags on it must get either
 * its own network's gateway, once the node says it serves it, or the direct route.
 */

const OLD_AGENT = [...nodeCapabilities, ENDPOINTS_GATEWAY_CAPABILITY];
const NEW_AGENT = [...OLD_AGENT, ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY];
const owner = (orgId: string) => buildPrincipal({ kind: 'user', userId: `user_${orgId}`, orgId, role: 'owner', platformAdmin: true });
const NETWORK = orgNetworkName('org_1');

const cleanup: Array<() => void> = [];
afterAll(() => {
	for (const fn of cleanup) fn();
});

interface Fixture {
	core: Core;
	nodes: Record<string, { id: string; token: string }>;
	beat(node: string, extra?: Partial<Heartbeat>): void;
	state(node: string): Promise<DesiredState>;
	/** What the app's copy on a node would start with. */
	app(node: string, slug?: string): Promise<{ workload: DesiredState['workloads'][number] | undefined; env: Record<string, string> }>;
}

function fixture(features: Partial<FeatureFlags>, names = ['edge'], capabilities: string[] = NEW_AGENT): Fixture {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-gateway-networks-'));
	const opened = createDb({ path: ':memory:' });
	cleanup.push(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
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
			features: { ...DEFAULT_FEATURES, DB_TLS: false, SERVICE_ENDPOINTS: true, ENDPOINTS_GATEWAY: true, ORG_NETWORKS: true, ...features },
		},
	});
	const nodes: Fixture['nodes'] = {};
	for (const [index, name] of names.entries()) {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner('org_1'), name).token, name });
		nodes[name] = { id: joined.nodeId, token: joined.token };
		core.nodes.update(owner('org_1'), joined.nodeId, { sliceMemoryMb: 8192 });
		opened.sqlite.run('UPDATE nodes SET private_address = ?, public_address = ? WHERE id = ?', [`10.47.1.${index + 2}`, `${name}:8080`, joined.nodeId]);
	}
	const beat: Fixture['beat'] = (name, extra = {}) =>
		void core.nodes.heartbeat(nodes[name]!.token, {
			nodeId: nodes[name]!.id,
			agentVersion: '0.1.0',
			actualStateVersion: core.nodes.stateVersion(),
			status: 'online',
			caddyOk: true,
			capabilities,
			releases: [],
			...extra,
		});
	for (const name of names) beat(name);
	const state: Fixture['state'] = (name) => core.nodes.desiredState(nodes[name]!.token);
	return {
		core,
		nodes,
		beat,
		state,
		async app(name, slug = 'web') {
			const workload = (await state(name)).workloads.find((entry) => entry.projectSlug === slug);
			const activation = workload ? core.workloads.activation(nodes[name]!.id, workload.id) : null;
			if (workload && activation) expect(activation.activationVersion).toBe(workload.activationVersion);
			return { workload, env: activation?.env ?? {} };
		},
	};
}

async function deploy(core: Core, { slug = 'web', orgId = 'org_1', database = 'main', placement = 'auto', port = 3000 } = {}): Promise<void> {
	const principal = owner(orgId);
	core.projects.create(principal, { slug, name: slug, runtime: 'container', placement } as never);
	const row = core.projects.requireRow(principal, slug);
	core.workloads.setSpec(principal, row, { runtime: 'container', image: `ghcr.io/acme/${slug}:1`, port } as never);
	core.databases.attach(principal, row, { database, envPrefix: 'DATABASE' });
	await core.deployments.deployImage(principal, core.projects.requireRow(principal, slug), { image: `ghcr.io/acme/${slug}:1`, promote: true });
}

const DIRECT_PORT = '5432';

describe('ENDPOINTS_GATEWAY with ORG_NETWORKS', () => {
	test('a container uses its own network’s gateway for the primary, pool and read endpoints once the node serves it', async () => {
		const f = fixture({});
		const db = f.core.databases.create(owner('org_1'), { name: 'main' });
		// The database alone makes the node prepare the organisation's network.
		expect((await f.state('edge')).gatewayNetworks).toEqual([NETWORK]);
		await deploy(f.core);

		// Not served yet: the direct route, and no host entry that would shadow it.
		const before = await f.app('edge');
		expect(before.env.DATABASE_HOST).toBe(databaseAlias(db.id));
		expect(before.env.DATABASE_PORT).toBe(DIRECT_PORT);
		expect(before.workload).not.toHaveProperty('gatewayHosts');
		expect(before.workload).not.toHaveProperty('addHosts');

		const version = f.core.nodes.stateVersion();
		f.beat('edge', { gatewayNetworks: [NETWORK] });
		expect(f.core.nodes.stateVersion()).toBeGreaterThan(version);

		const state = await f.state('edge');
		const after = await f.app('edge');
		expect(after.workload).toMatchObject({ networkName: NETWORK, gatewayHosts: [databaseAlias(db.id)] });
		const primary = state.serviceEndpoints.find((endpoint) => endpoint.role === 'primary');
		const pool = state.serviceEndpoints.find((endpoint) => endpoint.role === 'pool');
		const read = state.readEndpoints?.[0];
		for (const endpoint of [primary, pool, read]) {
			expect(endpoint).toMatchObject({ gatewayNetwork: NETWORK });
			expect(endpoint).not.toHaveProperty('gatewayAddress');
		}
		for (const [name, endpoint] of [['DATABASE', primary], ['DATABASE_POOL', pool], ['DATABASE_READ', read]] as const) {
			expect(after.env[`${name}_HOST`]).toBe(databaseAlias(db.id));
			expect(after.env[`${name}_PORT`]).toBe(String(endpoint!.localPort));
		}
		expect(after.env.DATABASE_URL).toContain(`@${databaseAlias(db.id)}:${primary!.localPort}/`);
		expect(JSON.stringify(state)).not.toContain(CONTAINER_GATEWAY_ADDRESS);
	});

	test('a same-node read endpoint dials the database without node mTLS, like the primary', async () => {
		const f = fixture({});
		f.core.databases.create(owner('org_1'), { name: 'main' });
		await deploy(f.core);
		expect((await f.state('edge')).readEndpoints?.[0]?.upstreams).toEqual([
			{ nodeId: f.nodes.edge!.id, address: '127.0.0.1', port: 15432, trust: 'pinned', tlsFingerprint: null },
		]);
	});

	test('a node that stops serving the network sends the app back to the direct route; a silent one changes nothing', async () => {
		const f = fixture({});
		f.core.databases.create(owner('org_1'), { name: 'main' });
		await deploy(f.core);
		f.beat('edge', { gatewayNetworks: [NETWORK] });
		const served = await f.app('edge');
		expect(served.env.DATABASE_PORT).not.toBe(DIRECT_PORT);
		const version = f.core.nodes.stateVersion();
		f.beat('edge');
		f.beat('edge', { gatewayNetworks: [NETWORK] });
		expect(f.core.nodes.stateVersion()).toBe(version);
		f.beat('edge', { gatewayNetworks: [] });
		expect((await f.app('edge')).env.DATABASE_PORT).toBe(DIRECT_PORT);
	});

	test('an agent that only knows the fixed address keeps marked containers on the direct route', async () => {
		const f = fixture({});
		f.core.databases.create(owner('org_1'), { name: 'main' });
		await deploy(f.core);
		f.beat('edge', { gatewayNetworks: [NETWORK] });
		expect(f.core.ctx.endpoints.marked((await f.app('edge')).workload!.projectId)).toBe(true);

		f.beat('edge', { capabilities: OLD_AGENT });
		const state = await f.state('edge');
		const { workload, env } = await f.app('edge');
		expect(env.DATABASE_PORT).toBe(DIRECT_PORT);
		expect(workload).not.toHaveProperty('gatewayHosts');
		expect(workload).not.toHaveProperty('addHosts');
		expect(state).not.toHaveProperty('gatewayNetworks');
		expect(JSON.stringify(state)).not.toContain('gatewayNetwork');
		expect(JSON.stringify(state)).not.toContain(CONTAINER_GATEWAY_ADDRESS);
		// Its ports stay reserved, so the update only switches the address.
		expect(state.serviceEndpoints.length).toBeGreaterThan(0);
	});

	test('each organisation’s endpoints name its own network only', async () => {
		const f = fixture({});
		const one = f.core.databases.create(owner('org_1'), { name: 'main' });
		const two = f.core.databases.create(owner('org_2'), { name: 'other' });
		await deploy(f.core);
		await deploy(f.core, { slug: 'web-two', orgId: 'org_2', database: 'other', port: 3001 });
		f.beat('edge', { gatewayNetworks: [NETWORK, orgNetworkName('org_2')] });
		const state = await f.state('edge');
		expect(state.gatewayNetworks).toEqual([NETWORK, orgNetworkName('org_2')].sort());
		for (const endpoint of [...state.serviceEndpoints, ...(state.readEndpoints ?? [])])
			expect(endpoint.gatewayNetwork).toBe(endpoint.serviceId === one.id ? NETWORK : orgNetworkName('org_2'));
		expect((await f.app('edge', 'web-two')).workload?.gatewayHosts).toEqual([databaseAlias(two.id)]);
	});

	test('a container off its database’s node names the gateway before the node confirms, because it has no other route', async () => {
		const f = fixture({}, ['edge', 'worker']);
		const db = f.core.databases.create(owner('org_1'), { name: 'main', placement: f.nodes.edge!.id });
		await deploy(f.core, { placement: f.nodes.worker!.id });
		const { workload, env } = await f.app('worker');
		expect(workload?.gatewayHosts).toEqual([databaseAlias(db.id)]);
		expect(Number(env.DATABASE_PORT)).toBeGreaterThanOrEqual(21_000);
	});

	test('an older agent is not given a container whose database is on another node', async () => {
		const f = fixture({}, ['edge', 'worker'], OLD_AGENT);
		f.core.databases.create(owner('org_1'), { name: 'main', placement: f.nodes.edge!.id });
		await deploy(f.core);
		// Falls back to today's placement: next to the database, on the direct route.
		expect((await f.app('worker')).workload).toBeUndefined();
		expect((await f.app('edge')).env.DATABASE_PORT).toBe(DIRECT_PORT);
	});
});

describe('ENDPOINTS_GATEWAY with ORG_NETWORKS off', () => {
	for (const [label, capabilities] of [['an older', OLD_AGENT], ['a current', NEW_AGENT]] as const)
		test(`${label} agent keeps the shared network’s gateway`, async () => {
			const f = fixture({ ORG_NETWORKS: false }, ['edge'], capabilities);
			const db = f.core.databases.create(owner('org_1'), { name: 'main' });
			await deploy(f.core);
			const state = await f.state('edge');
			const { workload, env } = await f.app('edge');
			expect(Number(env.DATABASE_PORT)).toBeGreaterThanOrEqual(21_000);
			expect(workload?.addHosts).toEqual([{ host: databaseAlias(db.id), address: CONTAINER_GATEWAY_ADDRESS }]);
			expect(state.serviceEndpoints[0]?.gatewayAddress).toBe(CONTAINER_GATEWAY_ADDRESS);
			expect(state.gatewayNetworks).toEqual(capabilities === NEW_AGENT ? ['yoal-workloads'] : undefined);
		});
});
