import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { CLUSTER_CONFIG_KEY, DEFAULT_FEATURES, type FeatureFlags } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { MemoryObjectStore } from './object-store/memory.ts';
import { buildPrincipal } from './orgs.ts';

/** HA mode (D519): one switch that hides every HA surface, check and alert on a single host. */
const NOW = Date.parse('2026-12-17T10:00:00Z');
const dirs: string[] = [];
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function install(features: Partial<FeatureFlags> = {}, stored?: unknown): { core: Core; sqlite: ReturnType<typeof createDb>['sqlite'] } {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-ha-mode-'));
	dirs.push(dir);
	const opened = createDb({ path: ':memory:' });
	if (stored !== undefined)
		opened.sqlite.run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)', [CLUSTER_CONFIG_KEY, JSON.stringify(stored), NOW]);
	const core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new MemoryObjectStore({ now: () => NOW }),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			now: () => NOW,
			features: { ...DEFAULT_FEATURES, ...features },
		},
	});
	return { core, sqlite: opened.sqlite };
}

function storedHa(sqlite: ReturnType<typeof createDb>['sqlite']): Record<string, unknown> {
	const row = sqlite.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?').get(CLUSTER_CONFIG_KEY);
	return (JSON.parse(row!.value) as { ha: Record<string, unknown> }).ha;
}

describe('HA mode resolution', () => {
	test('a fresh single-host install starts with HA mode off', () => {
		const { core } = install();
		expect(core.ctx.cluster.haModeEnabled()).toBe(false);
		expect(core.ctx.cluster.haMode()).toEqual({ enabled: false, chosen: null, holds: [] });
	});

	test('an install that already runs an HA profile starts on, held by the profile', () => {
		const { core } = install({}, { ha: { profile: 'ha' } });
		const mode = core.ctx.cluster.haMode();
		expect(mode.enabled).toBe(true);
		expect(mode.chosen).toBeNull();
		expect(mode.holds.map((hold) => hold.id)).toEqual(['profile']);
	});

	test('an HA feature flag holds the mode on, even against a stored off', () => {
		const { core } = install({ INGRESS_SET: true }, { ha: { enabled: false } });
		expect(core.ctx.cluster.haModeEnabled()).toBe(true);
		expect(core.ctx.cluster.haMode().holds.map((hold) => hold.id)).toEqual(['flag:INGRESS_SET']);
	});

	test('a steering driver or automatic failover holds the mode on', () => {
		const { core } = install({}, { steering: { driver: 'dns-failover' }, failover: { enabled: true } });
		expect(core.ctx.cluster.haMode().holds.map((hold) => hold.id)).toEqual(['steering', 'failover']);
	});
});

describe('HA mode switch', () => {
	test('turning it on and off stores only the choice', () => {
		const { core, sqlite } = install();
		expect(core.ctx.cluster.update(admin, { ha: { enabled: true } }).ha.enabled).toBe(true);
		expect(core.ctx.cluster.haModeEnabled()).toBe(true);
		expect(storedHa(sqlite).enabled).toBe(true);
		expect(core.ctx.cluster.update(admin, { ha: { enabled: false } }).ha.enabled).toBe(false);
		expect(storedHa(sqlite).enabled).toBe(false);
		expect(core.ctx.cluster.haMode().chosen).toBe(false);
	});

	test('saving another section never turns a derived mode into a stored choice', () => {
		const { core, sqlite } = install({ INGRESS_SET: true });
		expect(core.ctx.cluster.haModeEnabled()).toBe(true);
		core.ctx.cluster.update(admin, { overlay: { mode: 'mesh' } });
		expect('enabled' in storedHa(sqlite)).toBe(false);
	});

	test('echoing the derived value from the JSON editor stays derived', () => {
		const { core, sqlite } = install({ INGRESS_SET: true });
		core.ctx.cluster.update(admin, { ha: { enabled: true } });
		expect('enabled' in storedHa(sqlite)).toBe(false);
		expect(core.ctx.cluster.haMode().chosen).toBeNull();
	});

	test('applying an HA plane turns HA mode on', () => {
		const { core, sqlite } = install();
		core.ctx.cluster.update(admin, { ha: { planes: { agent: 'ha' } } });
		expect(storedHa(sqlite).enabled).toBe(true);
		expect(core.ctx.cluster.haModeEnabled()).toBe(true);
	});

	test('turning it off is refused while HA is in use, naming what holds it', () => {
		const { core } = install({ CONTROL_STANDBY: true });
		expect(() => core.ctx.cluster.update(admin, { ha: { enabled: false } })).toThrow(/YOAL_FEATURE_CONTROL_STANDBY is on/);
	});

	test('a database armed for automatic failover holds it on', () => {
		const { core, sqlite } = install();
		const nodeId = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'n1').token, name: 'n1' }).nodeId;
		sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
			 VALUES ('db_1', 'org_1', 'orders', '17', ?, 15432, 512, 'x', 'x', 'user_1', ?, ?)`,
			[nodeId, NOW, NOW],
		);
		expect(core.ctx.cluster.haMode().holds).toEqual([]);
		sqlite.run("UPDATE databases SET failover_mode = 'auto' WHERE id = 'db_1'");
		const mode = core.ctx.cluster.haMode();
		expect(mode.enabled).toBe(true);
		expect(mode.holds.map((hold) => hold.id)).toEqual(['database:orders']);
		expect(() => core.ctx.cluster.update(admin, { ha: { enabled: false } })).toThrow(/orders has automatic failover/);
	});
});

describe('turning HA mode off', () => {
	test('a plane left on is named by its plane, not as a single profile', () => {
		const { core } = install({}, { ha: { profile: 'single', planes: { workloads: 'single', agent: 'ha', controlPlane: 'single' } } });
		const [hold] = core.ctx.cluster.haMode().holds;
		expect(hold?.id).toBe('profile');
		expect(hold?.title).toBe('An HA plane is on (agent ha)');
	});

	test('it resets planes, steering and failover, and hands back the flags still on', async () => {
		const { core, sqlite } = install(
			{ INGRESS_SET: true, AGENT_DATAPLANE: true },
			{
				ha: { profile: 'single', planes: { workloads: 'single', agent: 'ha', controlPlane: 'single' } },
				steering: { driver: 'dns-failover' },
				failover: { enabled: true },
			},
		);
		const off = await core.ctx.cluster.turnHaModeOff(admin);
		expect(off.flags).toEqual(['INGRESS_SET', 'AGENT_DATAPLANE']);
		expect(off.left).toEqual([]);
		expect(off.notes.length).toBe(1);
		const config = core.ctx.cluster.get();
		expect(config.ha.planes).toEqual({ workloads: 'single', agent: 'standard', controlPlane: 'single' });
		expect(config.steering.driver).toBe('direct');
		expect(config.failover.enabled).toBe(false);
		expect(storedHa(sqlite).enabled).toBe(false);
		// Only the yoal.env lines hold it on now; they go with the restart.
		expect(core.ctx.cluster.haMode().holds.map((hold) => hold.id)).toEqual(['flag:INGRESS_SET', 'flag:AGENT_DATAPLANE']);
	});

	test('it disarms a database armed for automatic failover', async () => {
		const { core, sqlite } = install();
		const nodeId = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'n1').token, name: 'n1' }).nodeId;
		sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at, failover_mode)
			 VALUES ('db_1', 'org_1', 'orders', '17', ?, 15432, 512, 'x', 'x', 'user_1', ?, ?, 'auto')`,
			[nodeId, NOW, NOW],
		);
		const off = await core.ctx.cluster.turnHaModeOff(admin);
		expect(off.left).toEqual([]);
		expect(sqlite.query<{ failover_mode: string }, []>("SELECT failover_mode FROM databases WHERE id = 'db_1'").get()?.failover_mode).toBe('manual');
		expect(core.ctx.cluster.haModeEnabled()).toBe(false);
	});

	test('with no flags on, the mode is off at once', async () => {
		const { core } = install({}, { ha: { profile: 'ha' } });
		expect((await core.ctx.cluster.turnHaModeOff(admin)).flags).toEqual([]);
		expect(core.ctx.cluster.haMode()).toEqual({ enabled: false, chosen: false, holds: [] });
	});
});

describe('what HA mode hides', () => {
	test('HA alert kinds are neither routed nor listed while it is off', () => {
		const { core } = install();
		expect(core.ctx.alerts.systemRoute('failover:lease:lost')).toBeNull();
		expect(core.ctx.alerts.systemRoute('ha.slo_burn:x:critical:3600:0')).toBeNull();
		expect(core.ctx.alerts.systemRoute('node_offline:n1')).not.toBeNull();
		const kinds = core.ctx.alerts.systemAlerts(admin).alerts.map((alert) => alert.kind);
		expect(kinds).not.toContain('failover');
		expect(kinds).not.toContain('ha');
		core.ctx.cluster.update(admin, { ha: { enabled: true } });
		expect(core.ctx.alerts.systemRoute('failover:lease:lost')).not.toBeNull();
		expect(core.ctx.alerts.systemAlerts(admin).alerts.map((alert) => alert.kind)).toContain('ha');
	});

	test('the fleet doctor leaves HA checks out while it is off', () => {
		const { core } = install();
		const off = core.ctx.fleetDoctor.report(admin);
		expect(off.checks.some((check) => check.area === 'ha')).toBe(false);
		core.ctx.cluster.update(admin, { ha: { enabled: true } });
		const on = core.ctx.fleetDoctor.report(admin);
		expect(on.checks.some((check) => check.area === 'ha')).toBe(true);
	});
});
