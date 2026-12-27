import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	AGENT_DATAPLANE_CAPABILITY,
	AGENT_OFFLINE_BOOT_CAPABILITY,
	DATABASE_REPLICAS_CAPABILITY,
	DB_MEMBER_CAPABILITY,
	DEFAULT_FEATURES,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	HA_EPOCH_CAPABILITY,
	INGRESS_SET_CAPABILITY,
	PITR_REWIND_CAPABILITY,
	RELEASE_PHASE_CAPABILITY,
	type FeatureName,
} from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { MemoryObjectStore } from './object-store/memory.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * Wave 5 lane B (HA-PLAN H27, W14): `ha init`, the preflight and doctor checks, and the drill
 * runner, on fixture fleets built to pass and to fail each check.
 */
const NOW = Date.parse('2026-11-21T10:00:00Z');
const dirs: string[] = [];
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const CAPS = [
	INGRESS_SET_CAPABILITY,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	RELEASE_PHASE_CAPABILITY,
	HA_EPOCH_CAPABILITY,
	AGENT_DATAPLANE_CAPABILITY,
	AGENT_OFFLINE_BOOT_CAPABILITY,
	DATABASE_REPLICAS_CAPABILITY,
	DB_MEMBER_CAPABILITY,
	PITR_REWIND_CAPABILITY,
];

interface Fleet {
	core: Core;
	sqlite: ReturnType<typeof createDb>['sqlite'];
	store: MemoryObjectStore | LocalObjectStore;
	ids: Record<string, string>;
	setFlags(names: readonly FeatureName[], value: boolean): void;
}

/** One node with flags off (`single`), or three healthy nodes in three zones (`ha`). */
async function fleet(shape: 'single' | 'ha', options: { localStore?: boolean } = {}): Promise<Fleet> {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-w5-b-'));
	dirs.push(dir);
	const opened = createDb({ path: ':memory:' });
	const store = options.localStore
		? new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123')
		: new MemoryObjectStore({ now: () => NOW });
	const core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: store,
			...(options.localStore
				? {}
				: {
						platformStore: {
							kind: 'r2' as const,
							s3: {
								endpoint: 'https://r2.example.com',
								bucket: 'platform',
								region: 'auto',
								accessKeyId: 'PLATFORM_KEY',
								secretAccessKey: 'platform-secret-123',
								pathStyle: true,
							},
						},
					}),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => NOW,
			features: { ...DEFAULT_FEATURES },
		},
	});
	const ids: Record<string, string> = {};
	const names = shape === 'single' ? ['a1'] : ['a1', 'a2', 'a3'];
	for (const [index, name] of names.entries()) {
		ids[name] = core.nodes.join({ token: core.nodes.createJoinToken(admin, name).token, name }).nodeId;
		opened.sqlite.run(
			`UPDATE nodes SET status = 'online', zone = ?, roles_json = ?, capabilities_json = ?, agent_version = '0.1.0',
			   last_heartbeat_at = ?, certificate_fingerprint = 'sha256:aaaa', network_mode = 'external',
			   agent_plane_json = ? WHERE id = ?`,
			[
				`uksouth-${index + 1}`,
				JSON.stringify(['ingress', 'compute', 'data', 'control']),
				JSON.stringify(CAPS),
				NOW,
				JSON.stringify({ dataplaneActive: true, cachedStateVersion: 1, watchdogEnabled: true, endpointsActive: 0 }),
				ids[name]!,
			],
		);
		core.ctx.haDoctor.recordClock(ids[name]!, NOW, NOW);
	}
	for (const from of names)
		for (const to of names)
			if (from !== to)
				opened.sqlite.run('INSERT INTO node_links (from_node_id, to_node_id, rtt_ms, sampled_at, updated_at) VALUES (?, ?, 1.2, ?, ?)', [
					ids[from]!,
					ids[to]!,
					NOW,
					NOW,
				]);
	const setFlags = (list: readonly FeatureName[], value: boolean) => {
		for (const name of list) (core.ctx.config.features as Record<string, boolean>)[name] = value;
	};
	return { core, sqlite: opened.sqlite, store, ids, setFlags };
}

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('ha init', () => {
	test('apply needs a platform admin session; an API key gets 403 and an operator may only plan', async () => {
		const { core } = await fleet('ha');
		const key = buildPrincipal({ kind: 'apiKey', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true, credential: 'apiKey' } as never);
		await expect(core.haInit.apply(key, { profile: 'ha', apply: true })).rejects.toMatchObject({ status: 403 });
		const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'viewer', platformAdmin: false });
		expect(() => core.haInit.plan(member, { profile: 'ha' })).toThrow(expect.objectContaining({ status: 403 }));
	});

	test('three-plane HA (I17): Workloads + Agent HA applies with only ONE control node and CONTROL_STANDBY off, and Control Plane HA upgrades/reverts independently', async () => {
		const { core, sqlite, ids, setFlags } = await fleet('ha');
		// Make a2 and a3 pure workload nodes (no `control` role) — only a1 is a control node.
		for (const name of ['a2', 'a3']) {
			sqlite.run('UPDATE nodes SET roles_json = ? WHERE id = ?', [
				JSON.stringify(['ingress', 'compute', 'data']),
				ids[name]!,
			]);
		}
		// Turn on Workloads + Agent flags — CONTROL_STANDBY and DB_AUTO_PROMOTE remain OFF.
		setFlags(
			[
				'ENDPOINTS_GATEWAY',
				'RELEASE_PHASE',
				'INGRESS_SET',
				'SHARED_CERTIFICATES',
				'STEERING',
				'SYNC_REPLICA',
				'PITR_REWIND',
				'AGENT_DATAPLANE',
			],
			true,
		);

		const plan = core.haInit.plan(admin, { planes: { workloads: 'ha', agent: 'ha' } });
		expect(plan.blockers).toEqual([]);
		expect(plan.ready).toBe(true);
		expect(plan.plan.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(plan.preflight.planeSummaries?.workloads.ok).toBe(true);
		expect(plan.preflight.planeSummaries?.agent.ok).toBe(true);
		expect(plan.preflight.planeSummaries?.controlPlane.ok).toBe(true);

		const applied = await core.haInit.apply(admin, { planes: { workloads: 'ha', agent: 'ha' }, apply: true });
		expect(applied.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(applied.profile).toBe('ha');
		expect(core.cluster.get().ha.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(core.ha.view(admin).planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });

		// Attempting to upgrade Control Plane to HA refuses cleanly because only 1 control node exists and CONTROL_STANDBY is off.
		const cpBlocked = core.haInit.plan(admin, { planes: { controlPlane: 'ha' } });
		expect(cpBlocked.ready).toBe(false);
		expect(cpBlocked.flagsToChange.map((flag) => flag.name)).toEqual(['CONTROL_STANDBY']);
		expect(cpBlocked.blockers.some((b) => b.includes('second control node'))).toBe(true);

		// Grant `control` to a2 (in a second zone), enable CONTROL_STANDBY, and upgrade Control Plane independently.
		sqlite.run('UPDATE nodes SET roles_json = ? WHERE id = ?', [
			JSON.stringify(['ingress', 'compute', 'data', 'control']),
			ids['a2']!,
		]);
		setFlags(['CONTROL_STANDBY'], true);
		const cpApplied = await core.haInit.apply(admin, { planes: { controlPlane: 'ha' }, apply: true });
		expect(cpApplied.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'ha' });
		expect(core.cluster.get().ha.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'ha' });

		// Return ONLY Control Plane to single: Workloads HA + Agent HA stay active.
		setFlags(['CONTROL_STANDBY'], false);
		const cpReverted = await core.haInit.apply(admin, { planes: { controlPlane: 'single' }, apply: true });
		expect(cpReverted.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(core.cluster.get().ha.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(core.cluster.get().steering.driver).toBe('external-lb');
	});
});

describe('ha doctor dependents', () => {
	test('a running HA plane passes its own dependents; a gateway-marked app with nothing attached is not one', async () => {
		const { core, sqlite, ids, setFlags } = await fleet('ha');
		setFlags(['ENDPOINTS_GATEWAY', 'RELEASE_PHASE', 'INGRESS_SET', 'SHARED_CERTIFICATES', 'STEERING', 'SYNC_REPLICA', 'PITR_REWIND', 'AGENT_DATAPLANE'], true);
		await core.haInit.apply(admin, { planes: { workloads: 'ha', agent: 'ha' }, apply: true });
		const workload = (id: string, projectId: string) =>
			sqlite.run(
				`INSERT INTO workloads (id, org_id, project_id, deployment_id, runtime, spec_json, memory_mb, endpoints_gateway, created_at, updated_at)
				 VALUES (?, 'org_1', ?, 'dep_1', 'process', '{}', 128, 1, ?, ?)`,
				[id, projectId, NOW, NOW],
			);
		// Every deploy marks its project for the gateway; only the one with a database depends on it.
		workload('wld_plain', 'prj_plain');
		workload('wld_db', 'prj_db');
		sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
			 VALUES ('db_1', 'org_1', 'orders', '17', ?, 15432, 256, 'x', 'x', 'user_1', ?, ?)`,
			[ids['a1']!, NOW, NOW],
		);
		sqlite.run("INSERT INTO database_attachments (id, org_id, database_id, project_id, created_by, created_at) VALUES ('dba_1', 'org_1', 'db_1', 'prj_db', 'user_1', ?)", [NOW]);
		expect(core.ctx.haDoctor.haDependents().map((row) => `${row.kind}:${row.id}`)).toEqual(['gateway-attachment:wld_db', 'steering:external-lb']);

		const dependents = core.ctx.haDoctor.doctor(admin).checks.filter((check) => check.id === 'ha-dependents');
		expect(dependents.map((check) => check.status)).toEqual(['pass', 'pass']);
		expect(dependents[0]!.evidence[0]).toContain('blocks only turning that plane down');
		// Turning Workloads down is still refused on them.
		const down = core.haInit.plan(admin, { planes: { workloads: 'single' } });
		expect(down.ready).toBe(false);
	});
});

describe('the endpoint gateway on organisation networks (D522)', () => {
	test('a compute node whose agent cannot serve them fails the check, only while ORG_NETWORKS is on', async () => {
		const { core, sqlite, ids, setFlags } = await fleet('ha');
		setFlags(['ENDPOINTS_GATEWAY'], true);
		sqlite.run('UPDATE nodes SET capabilities_json = ? WHERE id = ?', [JSON.stringify(CAPS.filter((name) => name !== ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY)), ids['a2']!]);
		const failing = () =>
			core.haInit.plan(admin, { planes: { workloads: 'ha' } }).preflight.checks.filter((check) => check.id === 'node-capabilities' && check.status === 'fail');
		expect(failing().map((check) => check.title)).toEqual([`a2 runs an agent without ${ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY}`]);
		setFlags(['ORG_NETWORKS'], false);
		expect(failing()).toEqual([]);
	});
});

describe('join with --zone and --roles (node.sh, HA-PLAN §8 step 2)', () => {
	test('a join token carries the roles it allows: a join may take a subset, never more, and a token without roles allows none', async () => {
		const { core, sqlite } = await fleet('ha');
		const rolesOf = (id: string) => sqlite.query<{ roles_json: string | null }, [string]>('SELECT roles_json FROM nodes WHERE id = ?').get(id)?.roles_json;
		// A token made without roles: asking for ingress (which would hand over the wildcard key) is refused.
		const bare = core.nodes.createJoinToken(admin, 'c1');
		expect(() => core.nodes.join({ token: bare.token, name: 'c1', roles: ['ingress'] })).toThrow(/allows no roles.*ingress/);
		// The refusal does not spend the token: it still joins with today's defaults.
		expect(rolesOf(core.nodes.join({ token: bare.token, name: 'c1' }).nodeId)).toBeNull();
		// A token for compute and data cannot be used to become an ingress.
		const worker = core.nodes.createJoinToken(admin, 'c2', { roles: ['compute', 'data'] });
		expect(() => core.nodes.join({ token: worker.token, name: 'c2', roles: ['compute', 'ingress'] })).toThrow(/does not allow ingress/);
		expect(rolesOf(core.nodes.join({ token: worker.token, name: 'c2', roles: ['data'] }).nodeId)).toBe('["data"]');
		expect(() => core.nodes.createJoinToken(admin, 'c3', { roles: ['router' as never] })).toThrow(/Invalid roles/);
		expect(sqlite.query<{ roles_json: string | null }, []>("SELECT roles_json FROM node_join_tokens WHERE node_name = 'c2'").get()?.roles_json).toBe('["compute","data"]');
		expect(bare.fleetHa).toBe(false);
	});

	test('D302: once the Workloads plane is HA a token without roles allows ingress,compute,data and a bare join takes them; explicit roles win', async () => {
		const { core, sqlite } = await fleet('ha');
		const rolesOf = (id: string) => sqlite.query<{ roles_json: string | null }, [string]>('SELECT roles_json FROM nodes WHERE id = ?').get(id)?.roles_json;
		core.ctx.cluster.update(admin, { ha: { planes: { workloads: 'ha' } } });
		const bare = core.nodes.createJoinToken(admin, 'h1');
		expect(bare.fleetHa).toBe(true);
		expect(bare.roles).toEqual(['ingress', 'compute', 'data']);
		expect(rolesOf(core.nodes.join({ token: bare.token, name: 'h1' }).nodeId)).toBe('["ingress","compute","data"]');
		// The printed line passes --roles; asking for them (or a subset) is allowed by the HA default.
		const printed = core.nodes.createJoinToken(admin, 'h2');
		expect(rolesOf(core.nodes.join({ token: printed.token, name: 'h2', roles: ['ingress', 'compute', 'data'] }).nodeId)).toBe('["ingress","compute","data"]');
		// Explicit token roles win, with or without node.sh --roles.
		const explicit = core.nodes.createJoinToken(admin, 'h3', { roles: ['compute'] });
		expect(explicit.roles).toEqual(['compute']);
		expect(rolesOf(core.nodes.join({ token: explicit.token, name: 'h3' }).nodeId)).toBe('["compute"]');
		const subset = core.nodes.createJoinToken(admin, 'h4');
		expect(rolesOf(core.nodes.join({ token: subset.token, name: 'h4', roles: ['data'] }).nodeId)).toBe('["data"]');
	});

	test('D302: an install.sh --profile ha control plane (INGRESS_SET on, planes still single) already joins workers as ingress', async () => {
		const { core, sqlite, setFlags } = await fleet('ha');
		setFlags(['INGRESS_SET'], true);
		expect(core.ctx.cluster.get().ha.planes.workloads).toBe('single');
		const bare = core.nodes.createJoinToken(admin, 'f1');
		expect(bare.fleetHa).toBe(true);
		const id = core.nodes.join({ token: bare.token, name: 'f1' }).nodeId;
		expect(sqlite.query<{ roles_json: string | null }, [string]>('SELECT roles_json FROM nodes WHERE id = ?').get(id)?.roles_json).toBe('["ingress","compute","data"]');
		setFlags(['INGRESS_SET'], false);
	});
});
