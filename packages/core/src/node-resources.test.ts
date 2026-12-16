import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, type Heartbeat } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { fleetSeries, RESOURCE_MINUTE_KEEP_MS, type NodeResourceSeries } from './node-resources.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-node-resources-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-12-16T10:00:05Z');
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
		features: { ...DEFAULT_FEATURES },
		now: () => clock,
	},
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'viewer' });
const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'box').token, name: 'box' });

const GiB = 1024 ** 3;
function beat(stats: Heartbeat['stats']): void {
	core.nodes.heartbeat(node.token, {
		nodeId: node.nodeId,
		agentVersion: '0.1.0',
		actualStateVersion: core.nodes.stateVersion(),
		status: 'online',
		caddyOk: true,
		releases: [],
		stats,
	});
}
const stats = (cpu: number, memoryGiB: number, diskGiB: number, load = 1): Heartbeat['stats'] => ({
	cpuPercent: cpu,
	memoryBytes: memoryGiB * GiB,
	memoryTotalBytes: 16 * GiB,
	diskUsedBytes: diskGiB * GiB,
	diskTotalBytes: 100 * GiB,
	uptimeSeconds: 100,
	load1: load,
});

describe('node resource history (D518)', () => {
	test('heartbeats fold into minute and hour buckets with averages and peaks', () => {
		beat(stats(10, 4, 20, 0.5));
		clock += 10_000;
		beat(stats(30, 6, 21, 1.5));
		clock += 60_000; // next minute
		beat(stats(50, 8, 22, 2));

		const minutes = core.nodeResources.history(admin, { from: clock - 3_600_000, to: clock + 60_000, interval: '1m' });
		const series = minutes.nodes.find((item) => item.nodeId === node.nodeId)!;
		expect(series.points).toHaveLength(2);
		const [first, second] = series.points;
		expect(first!.cpuPercent).toBe(20);
		expect(first!.cpuMaxPercent).toBe(30);
		expect(first!.memoryUsedBytes).toBe(5 * GiB);
		expect(first!.memoryMaxBytes).toBe(6 * GiB);
		expect(first!.load1).toBe(1);
		expect(first!.diskUsedBytes).toBe(21 * GiB);
		expect(second!.cpuPercent).toBe(50);

		const hours = core.nodeResources.history(admin, { from: clock - 7 * 86_400_000, to: clock + 3_600_000, interval: '1h' });
		const hour = hours.nodes[0]!.points;
		expect(hour).toHaveLength(1);
		expect(hour[0]!.cpuPercent).toBe(30);
		expect(hour[0]!.cpuMaxPercent).toBe(50);
		expect(hours.fleet[0]!.nodes).toBe(1);
	});

	test('a beat without CPU or memory is not recorded', () => {
		clock += 60_000;
		beat({ uptimeSeconds: 5 });
		const minutes = core.nodeResources.history(admin, { from: clock - 60_000, to: clock + 60_000, interval: '1m' });
		expect(minutes.nodes[0]!.points.filter((point) => point.at >= Math.floor(clock / 60_000) * 60_000)).toHaveLength(0);
	});

	test('only platform admins read it, and ranges past the tier are refused', () => {
		expect(() => core.nodeResources.history(member, { from: clock - 60_000, to: clock, interval: '1m' })).toThrow();
		expect(() =>
			core.nodeResources.history(admin, { from: clock - 7 * 86_400_000, to: clock, interval: '1m' }),
		).toThrow(/48 hours/);
	});

	test('prune drops minute buckets after 48 h and keeps hours', () => {
		const removed = core.nodeResources.prune(clock + RESOURCE_MINUTE_KEEP_MS + 120_000);
		expect(removed).toBeGreaterThan(0);
		const left = opened.sqlite.query<{ resolution: string }, []>('SELECT resolution FROM node_resource_history').all();
		expect(left.every((row) => row.resolution === 'h')).toBe(true);
	});

	test('fleet CPU is weighted by logical CPUs; memory and disk are summed', () => {
		const at = 0;
		const point = (cpu: number, memory: number, disk: number) => ({
			at,
			cpuPercent: cpu,
			cpuMaxPercent: cpu,
			memoryUsedBytes: memory,
			memoryMaxBytes: memory,
			memoryTotalBytes: 10,
			load1: 1,
			load1Max: 1,
			diskUsedBytes: disk,
			diskTotalBytes: 100,
		});
		const series: NodeResourceSeries[] = [
			{ nodeId: 'a', name: 'a', status: 'online', cpus: 2, points: [point(100, 4, 10)] },
			{ nodeId: 'b', name: 'b', status: 'online', cpus: 6, points: [point(0, 2, 30)] },
		];
		const [fleet] = fleetSeries(series);
		expect(fleet!.cpuPercent).toBe(25);
		expect(fleet!.cpuMaxPercent).toBe(100);
		expect(fleet!.memoryUsedBytes).toBe(6);
		expect(fleet!.memoryTotalBytes).toBe(20);
		expect(fleet!.diskUsedBytes).toBe(40);
		expect(fleet!.nodes).toBe(2);
	});
});
