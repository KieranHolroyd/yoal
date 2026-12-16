import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, type EdgeStatus } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { MemoryObjectStore } from './object-store/memory.ts';
import { buildPrincipal } from './orgs.ts';
import { fleetAreaForHaCheck } from './fleet-doctor.ts';
import { haRoleChanges } from './ha-roles.ts';
import { MESH_PROBE_TIMEOUT_MS, advanceMeshPairs, meshPairKey, type MeshPair } from './overlay-mesh.ts';
import type { OverlayNode } from './overlay.ts';
import { OverlayMeshService } from './overlay-mesh-service.ts';

/** One view of fleet health (D440–D446): the fleet doctor, HA roles and mesh probe errors. */
const NOW = Date.parse('2026-12-15T10:00:00Z');
const DAY = 86_400_000;
const dirs: string[] = [];
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'viewer' });

afterAll(() => {
	for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

interface Fleet {
	core: Core;
	sqlite: ReturnType<typeof createDb>['sqlite'];
	ids: Record<string, string>;
}

function fleet(names: string[] = ['a1', 'a2']): Fleet {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-fleet-health-'));
	dirs.push(dir);
	const opened = createDb({ path: ':memory:' });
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
			features: { ...DEFAULT_FEATURES },
		},
	});
	const ids: Record<string, string> = {};
	for (const [index, name] of names.entries()) {
		ids[name] = core.nodes.join({ token: core.nodes.createJoinToken(admin, name).token, name }).nodeId;
		opened.sqlite.run(
			`UPDATE nodes SET status = 'online', zone = ?, roles_json = ?, agent_version = '0.1.0', last_heartbeat_at = ?,
			   network_mode = 'external', stats_json = ? WHERE id = ?`,
			[
				`z${index + 1}`,
				JSON.stringify(index === 0 ? ['ingress', 'compute', 'data', 'control'] : ['compute', 'data']),
				NOW,
				JSON.stringify({ diskTotalBytes: 100 * 1024 ** 3, diskUsedBytes: 10 * 1024 ** 3, diskFreeBytes: 90 * 1024 ** 3 }),
				ids[name]!,
			],
		);
	}
	return { core, sqlite: opened.sqlite, ids };
}

function setEdge(f: Fleet, node: string, edge: EdgeStatus, at = NOW): void {
	f.sqlite.run('UPDATE nodes SET edge_status_json = ?, edge_status_at = ? WHERE id = ?', [JSON.stringify(edge), at, f.ids[node]!]);
}

const healthyEdge = (): EdgeStatus => ({
	validate: { ok: true, at: new Date(NOW).toISOString(), version: 3 },
	reload: { ok: true, at: new Date(NOW).toISOString(), durationMs: 40 },
	caddyGroups: { ok: true, at: new Date(NOW).toISOString() },
	certificates: [{ host: 'sites.test', notAfter: new Date(NOW + 60 * DAY).toISOString(), issuer: "Let's Encrypt" }],
});

describe('fleet doctor (D440)', () => {
	test('a healthy two-node fleet is ok, with every check carrying a fix link', () => {
		const f = fleet();
		setEdge(f, 'a1', healthyEdge());
		setEdge(f, 'a2', healthyEdge());
		const report = f.core.ctx.fleetDoctor.report(admin);
		expect(report.checks.filter((check) => check.status === 'fail')).toEqual([]);
		expect(report.ok).toBe(true);
		const areas = report.areas.map((area) => area.area);
		for (const area of ['nodes', 'drain', 'updates', 'edge', 'certificates', 'disk'] as const) expect(areas).toContain(area);
		for (const check of report.checks) {
			expect(['pass', 'warn', 'fail']).toContain(check.status);
			expect(check.href.startsWith('/')).toBe(true);
		}
		expect(report.checks.find((check) => check.area === 'edge' && check.subject?.name === 'a1')?.title).toContain('healthy');
	});

	test('a rejected config, a Caddy outside the agent group and an expiring certificate fail', () => {
		const f = fleet();
		setEdge(f, 'a1', {
			...healthyEdge(),
			validate: { ok: false, at: new Date(NOW).toISOString(), error: 'loading new config: tls: unknown issuer', version: 4 },
			caddyGroups: { ok: false, at: new Date(NOW).toISOString(), detail: 'Groups: 33' },
			certificates: [{ host: 'sites.test', notAfter: new Date(NOW + 2 * DAY).toISOString(), issuer: 'R11' }],
		});
		const report = f.core.ctx.fleetDoctor.report(admin);
		expect(report.ok).toBe(false);
		const failing = report.checks.filter((check) => check.status === 'fail');
		expect(failing.map((check) => check.id)).toEqual(expect.arrayContaining(['edge.validate', 'edge.groups', 'certificates.served']));
		const groups = failing.find((check) => check.id === 'edge.groups')!;
		expect(groups.fix?.value).toContain('systemctl restart caddy');
		expect(groups.href).toBe('/nodes');
		// Failures come first.
		expect(report.checks[0]!.status).toBe('fail');
	});

	test('a stale edge report is not evidence; an older agent is noted without failing', () => {
		const f = fleet();
		setEdge(f, 'a1', { ...healthyEdge(), validate: { ok: false, at: new Date(NOW).toISOString(), error: 'old' } }, NOW - 10 * 60_000);
		const report = f.core.ctx.fleetDoctor.report(admin);
		expect(report.checks.some((check) => check.id === 'edge.validate')).toBe(false);
		const unreported = report.checks.find((check) => check.id === 'edge.unreported')!;
		expect(unreported.status).toBe('pass');
		expect(unreported.evidence[0]).toContain('a2');
	});

	test('a draining node warns, and a failed node update fails with a retry', () => {
		const f = fleet();
		f.sqlite.run("UPDATE nodes SET status = 'draining' WHERE id = ?", [f.ids['a2']!]);
		f.sqlite.run(
			"UPDATE nodes SET update_version = '0.2.0', update_generation = 1, update_failed_generation = 1, update_error = 'signature mismatch' WHERE id = ?",
			[f.ids['a1']!],
		);
		const report = f.core.ctx.fleetDoctor.report(admin);
		const drain = report.checks.find((check) => check.area === 'drain')!;
		expect(drain.subject?.name).toBe('a2');
		expect(drain.status).toBe('warn');
		const update = report.checks.find((check) => check.id === 'updates.node')!;
		expect(update.status).toBe('fail');
		expect(update.evidence[0]).toBe('signature mismatch');
		expect(update.fix?.value).toContain('yoal nodes update a1');
	});

	test('a failed Yoal update in the last week fails the updates area', () => {
		const f = fleet();
		f.core.ctx.inbox.activities.track({
			source: 'self-update',
			sourceId: 'run_1',
			kind: 'self-update',
			title: 'Update to v0.2.0',
			orgId: null,
			visibility: 'platform',
			status: 'failed',
			error: 'checksum mismatch',
		});
		const report = f.core.ctx.fleetDoctor.report(admin);
		const self = report.checks.find((check) => check.id === 'updates.self')!;
		expect(self.status).toBe('fail');
		expect(self.evidence[0]).toContain('checksum mismatch');
		expect(self.href).toBe('/settings/updates');
	});

	test('a database with no off-node backup warns on a single install and links to the database', () => {
		const f = fleet();
		f.sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
			 VALUES ('db_1', 'org_1', 'orders', '17', ?, 15432, 256, 'x', 'x', 'user_1', ?, ?)`,
			[f.ids['a1']!, NOW, NOW],
		);
		const backup = f.core.ctx.fleetDoctor.report(admin).checks.find((check) => check.area === 'backups')!;
		expect(backup.status).toBe('warn');
		expect(backup.href).toBe('/databases/orders');
	});

	test('a full data disk fails the disk area', () => {
		const f = fleet();
		f.sqlite.run('UPDATE nodes SET stats_json = ? WHERE id = ?', [
			JSON.stringify({ diskTotalBytes: 100 * 1024 ** 3, diskUsedBytes: 97 * 1024 ** 3, diskFreeBytes: 3 * 1024 ** 3 }),
			f.ids['a2']!,
		]);
		const disk = f.core.ctx.fleetDoctor.report(admin).checks.find((check) => check.area === 'disk' && check.status === 'fail')!;
		expect(disk.subject?.name).toBe('a2');
	});

	test('only platform operators may read it', () => {
		const f = fleet();
		expect(() => f.core.ctx.fleetDoctor.report(member)).toThrow();
	});

	test('HA checks map to their areas', () => {
		const node = { kind: 'node' as const, id: 'n', name: 'n' };
		expect(fleetAreaForHaCheck({ id: 'nodes', title: 'n is silent', subject: node })).toBe('nodes');
		expect(fleetAreaForHaCheck({ id: 'nodes', title: 'Workload nodes', subject: null })).toBe('ha');
		expect(fleetAreaForHaCheck({ id: 'headroom', title: "n's data disk", subject: node })).toBe('disk');
		expect(fleetAreaForHaCheck({ id: 'node-capabilities', title: 'n runs agent 0.1', subject: node })).toBe('updates');
		expect(fleetAreaForHaCheck({ id: 'clocks', title: 'Clocks', subject: node })).toBe('ha');
	});
});

describe('heartbeat edge report (D442)', () => {
	test('is stored on the node and shown on its view; a heartbeat without it keeps the last one', () => {
		const f = fleet([]);
		const joined = f.core.nodes.join({ token: f.core.nodes.createJoinToken(admin, 'edge-1').token, name: 'edge-1' });
		const base = { nodeId: joined.nodeId, agentVersion: '0.1.0', actualStateVersion: 0, status: 'online' as const, caddyOk: true, releases: [] };
		f.core.ctx.nodes.heartbeat(joined.token, { ...base, edge: healthyEdge() });
		let view = f.core.ctx.nodes.list(admin).find((node) => node.name === 'edge-1')!;
		expect(view.edge?.validate?.ok).toBe(true);
		expect(view.edge?.certificates?.[0]?.issuer).toBe("Let's Encrypt");
		expect(view.edgeAt).toBe(new Date(NOW).toISOString());
		// An older agent sends no edge block: the last report stays.
		f.core.ctx.nodes.heartbeat(joined.token, base);
		view = f.core.ctx.nodes.list(admin).find((node) => node.name === 'edge-1')!;
		expect(view.edge?.reload?.durationMs).toBe(40);
	});
});

describe('HA roles (D444)', () => {
	test('a moved primary is a change for both nodes; a new database or replica is not', () => {
		const names = new Map([
			['n1', 'node-1'],
			['n2', 'node-2'],
		]);
		const before = { control: { n1: 'primary', n2: 'standby' }, primaries: { db1: 'n1' }, tokens: {} };
		expect(haRoleChanges(before, { ...before, primaries: { db1: 'n1', db2: 'n2' } }, names).reasons).toEqual([]);
		const moved = haRoleChanges(before, { ...before, primaries: { db1: 'n2' } }, names, new Map([['db1', 'orders']]));
		expect(moved.reasons).toEqual(['orders: primary moved from node-1 to node-2']);
		expect(moved.nodeIds).toEqual(['n1', 'n2']);
		const failover = haRoleChanges(before, { ...before, control: { n1: 'standby', n2: 'primary' } }, names);
		expect(failover.reasons).toEqual(['node-1: control plane primary → standby', 'node-2: control plane standby → primary']);
		// A standby that joins is not a change.
		expect(haRoleChanges(before, { ...before, control: { ...before.control, n3: 'joining' } }, names).reasons).toEqual([]);
	});

	test('track stores a baseline, records a failover as an activity, and view marks the nodes', () => {
		const f = fleet();
		f.sqlite.run(
			`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
			 VALUES ('db_1', 'org_1', 'orders', '17', ?, 15432, 256, 'x', 'x', 'user_1', ?, ?)`,
			[f.ids['a1']!, NOW, NOW],
		);
		f.sqlite.run(
			`INSERT INTO database_replicas (id, database_id, node_id, status, slot, primary_generation, replay_lsn, reported_at, created_at, updated_at)
			 VALUES ('dbr_1', 'db_1', ?, 'streaming', 's1', 1, '0/1', ?, ?, ?)`,
			[f.ids['a2']!, NOW, NOW, NOW],
		);
		expect(f.core.ctx.haRoles.track()).toBeNull();
		let view = f.core.ctx.haRoles.view(admin);
		expect(view.lastChangeAt).toBeNull();
		const a1 = view.nodes.find((node) => node.name === 'a1')!;
		expect(a1.control).toBe('primary');
		expect(a1.databasePrimaries.map((db) => db.name)).toEqual(['orders']);
		expect(view.nodes.find((node) => node.name === 'a2')!.databaseReplicas.map((db) => db.name)).toEqual(['orders']);

		// The replica is promoted: the primary now runs on a2.
		f.sqlite.run('UPDATE databases SET node_id = ? WHERE id = ?', [f.ids['a2']!, 'db_1']);
		f.sqlite.run("UPDATE database_replicas SET node_id = ? WHERE id = 'dbr_1'", [f.ids['a1']!]);
		const change = f.core.ctx.haRoles.track();
		expect(change?.reasons).toEqual(['orders: primary moved from a1 to a2']);
		view = f.core.ctx.haRoles.view(admin);
		expect(view.lastChangeAt).not.toBeNull();
		const a2 = view.nodes.find((node) => node.name === 'a2')!;
		expect(a2.changed?.before).toEqual(['db-replica:orders']);
		expect(a2.changed?.after).toEqual(['db-primary:orders']);
		const activity = f.sqlite
			.query<{ kind: string; visibility: string; status: string; message: string }, []>(
				"SELECT kind, visibility, status, message FROM activities WHERE source = 'system' AND kind = 'ha.role-change'",
			)
			.get();
		expect(activity).toEqual({ kind: 'ha.role-change', visibility: 'platform', status: 'succeeded', message: 'orders: primary moved from a1 to a2' });
		// Nothing moved since: no second activity.
		expect(f.core.ctx.haRoles.track()).toBeNull();
		expect(f.sqlite.query<{ n: number }, []>("SELECT count(*) AS n FROM activities WHERE kind = 'ha.role-change'").get()!.n).toBe(1);
	});

	test('only platform viewers may read the role map', () => {
		const f = fleet(['a1']);
		expect(() => f.core.ctx.haRoles.view(member)).toThrow();
	});
});

describe('mesh probe errors (D446)', () => {
	const node = (id: string, endpoint: string | null): OverlayNode => ({
		id,
		name: id,
		zone: id,
		roles: ['compute'],
		networkMode: 'yoal',
		privateAddress: `10.90.0.${id === 'a' ? 2 : 3}`,
		wgPublicKey: `key-${id}`,
		wgEndpoint: endpoint,
		lanEndpoint: null,
		meshCapable: true,
	});
	const nodes = [node('a', '198.51.100.1:51820'), node('b', null)];

	test('a probe that never handshakes records why, and keeps it after it recovers', () => {
		const first = advanceMeshPairs(nodes, new Map(), [], NOW).pairs;
		expect(first[0]!.state).toBe('probing');
		const previous = new Map<string, MeshPair>(first.map((pair) => [meshPairKey(pair.a, pair.b), pair]));
		const relayed = advanceMeshPairs(nodes, previous, [], NOW + MESH_PROBE_TIMEOUT_MS).pairs[0]!;
		expect(relayed.state).toBe('relayed');
		expect(relayed.lastError).toContain('Neither node reported the other');
		expect(relayed.lastErrorAt).toBe(NOW + MESH_PROBE_TIMEOUT_MS);

		// Observed but never handshaken: the NAT or port message.
		const seen = {
			nodeId: 'a',
			receivedAt: NOW + MESH_PROBE_TIMEOUT_MS,
			status: { interface: 'yoal0', listenPort: 51820, peers: [{ publicKey: 'key-b', endpoint: null, latestHandshakeAt: null, rxBytes: 0, txBytes: 0 }] },
		};
		const blocked = advanceMeshPairs(nodes, previous, [seen as never], NOW + MESH_PROBE_TIMEOUT_MS).pairs[0]!;
		expect(blocked.lastError).toContain('symmetric NAT or a blocked UDP port');
	});

	test('the summary carries the error and its time', () => {
		const f = fleet(['a1']);
		f.core.ctx.cluster.update(admin, { overlay: { mode: 'mesh' } } as never);
		f.sqlite.run(
			`INSERT INTO overlay_mesh_pairs (node_a, node_b, state, since, attempts, retry_at, endpoints, last_handshake_at, last_error, last_error_at, updated_at)
			 VALUES ('a', 'b', 'relayed', ?, 1, ?, '- -', NULL, 'No handshake', ?, ?)`,
			[NOW, NOW + 300_000, NOW, NOW],
		);
		// A fresh service: the switch above already cached the (then empty) pair table.
		f.core.ctx.overlayMesh = new OverlayMeshService(f.core.ctx);
		const pair = f.core.ctx.overlayMesh.summary().pairs[0]!;
		expect(pair.lastError).toBe('No handshake');
		expect(pair.lastErrorAt).toBe(new Date(NOW).toISOString());
		const mesh = f.core.ctx.fleetDoctor.report(admin).checks.find((check) => check.area === 'mesh')!;
		expect(mesh.status).toBe('warn');
		expect(mesh.evidence[0]).toContain('No handshake');
		expect(mesh.href).toBe('/nodes/vpn');
	});
});
