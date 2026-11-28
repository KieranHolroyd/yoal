import { describe, expect, test } from 'bun:test';
import {
	findPool,
	membersInput,
	moveSummary,
	parseExternalWitness,
	parseMemberSpec,
	poolDetails,
	poolTable,
	resolveDisks,
	resolveNode,
	type PoolOverview,
	type PoolView,
} from './disk-pools.ts';

const pool: PoolView = {
	id: 'dpl_0123456789abcdef01234567',
	name: 'media',
	tier: 'fast',
	state: 'ready',
	message: null,
	mountPath: '/mnt/yoal-pools/media',
	version: '0.20.0',
	upgradeTo: null,
	minFreeGb: 10,
	diskId: 'dsk_pool',
	diskNodeId: 'node_a',
	externalWitness: { name: 'pi', host: '192.168.1.9', address: '192.168.1.9:19940', lastOkAt: null, error: 'connection refused' },
	failover: null,
	benches: [],
	members: [
		{
			nodeId: 'node_a',
			nodeName: 'nas',
			role: 'primary',
			mode: 'async',
			network: 'private',
			address: '192.168.0.2:19940',
			acting: true,
			statusAt: null,
			status: { state: 'running', error: null, role: 'primary', epoch: 3, behindOps: null, lastHeardAt: null, replicas: [{ nodeId: 'node_b', ackedOps: 9, behindOps: 1, durableOps: 8 }], degraded: [] },
			disks: [
				{ id: 'dsk_nvme', name: 'nvme', tier: 'fast', totalBytes: 1000, freeBytes: 400, draining: false, drain: null },
				{ id: 'dsk_old', name: 'old', tier: 'bulk', totalBytes: 2000, freeBytes: 1000, draining: true, drain: { remainingEntries: 12, remainingBytes: 4096, done: false, blocked: ['a.db: open'] } },
			],
		},
		{
			nodeId: 'node_b',
			nodeName: 'edge',
			role: 'replica',
			mode: 'sync',
			network: 'private',
			address: '192.168.0.3:19940',
			acting: false,
			statusAt: null,
			status: null,
			disks: [{ id: 'dsk_ssd', name: 'ssd', tier: 'fast', totalBytes: null, freeBytes: null, draining: false, drain: null }],
		},
	],
};

const overview: PoolOverview = {
	enabled: true,
	pools: [pool],
	candidates: [
		{ nodeId: 'node_a', nodeName: 'nas', capable: true, privateNetwork: 'lan', disks: [{ id: 'dsk_hdd', name: 'hdd', tier: 'bulk', sizeBytes: 1, freeBytes: 1 }] },
		{ nodeId: 'node_c', nodeName: 'spare', capable: true, privateNetwork: null, disks: [] },
	],
};

describe('disk-pool CLI helpers', () => {
	test('member specs: node, disks, mode and network', () => {
		expect(parseMemberSpec('nas:nvme,hdd', 'primary')).toEqual({ node: 'nas', disks: ['nvme', 'hdd'] });
		expect(parseMemberSpec('edge:ssd:sync:private', 'replica')).toEqual({ node: 'edge', disks: ['ssd'], mode: 'sync', network: 'private' });
		expect(parseMemberSpec('pi', 'witness')).toEqual({ node: 'pi', disks: [] });
		expect(() => parseMemberSpec('nas', 'primary')).toThrow('at least one disk');
		expect(() => parseMemberSpec('nas:nvme:sync', 'primary')).toThrow('only replicas');
		expect(() => parseMemberSpec('nas:nvme:fast', 'primary')).toThrow('not sync');
	});

	test('external witness specs', () => {
		expect(parseExternalWitness('pi@192.168.1.9')).toEqual({ name: 'pi', host: '192.168.1.9' });
		expect(parseExternalWitness('pi@[fd00::9]')).toEqual({ name: 'pi', host: 'fd00::9' });
		expect(() => parseExternalWitness('192.168.1.9')).toThrow('name@ip');
	});

	test('names resolve to ids; draining disks stay out of the membership so they keep draining', () => {
		expect(findPool(overview, 'media').id).toBe(pool.id);
		expect(() => findPool(overview, 'nope')).toThrow('No disk pool');
		expect(resolveNode(overview, 'spare')).toEqual({ id: 'node_c', name: 'spare' });
		expect(resolveNode(overview, 'edge')).toEqual({ id: 'node_b', name: 'edge' });
		expect(resolveDisks(overview, 'node_a', ['hdd', 'nvme'], pool)).toEqual(['dsk_hdd', 'dsk_nvme']);
		expect(() => resolveDisks(overview, 'node_a', ['ssd'], pool)).toThrow('No disk "ssd"');
		expect(membersInput(pool)).toEqual([
			{ nodeId: 'node_a', role: 'primary', mode: 'async', network: 'private', diskIds: ['dsk_nvme'] },
			{ nodeId: 'node_b', role: 'replica', mode: 'sync', network: 'private', diskIds: ['dsk_ssd'] },
		]);
	});

	test('the table and the details show drains, replication and the witness', () => {
		expect(poolTable([pool])).toContain('nas* edge pi(w)');
		const details = poolDetails(pool);
		expect(details).toContain('holds the lease');
		expect(details).toContain('replica node_b: acked 9, on disk 8, 1 behind');
		expect(details).toContain('draining: 12 entries');
		expect(details).toContain('a.db: open');
		expect(details).toContain('pi — external witness, 192.168.1.9:19940: not heard from yet (connection refused)');
		expect(poolDetails({ ...pool, failover: { fromNodeId: 'node_a', fromNodeName: 'nas', toNodeId: 'node_b', toNodeName: 'edge', automatic: false } })).toContain(
			'yoal disk-pool follow media',
		);
	});

	test('the move summary', () => {
		expect(
			moveSummary({ from: 'a', to: 'b', databases: ['shop'], storage: [], queues: [], volumes: ['data'], workloads: 2, skipped: ['database big (it has replicas)'] }),
		).toBe("Moved the pool's disk and database shop, 1 app volume(s), 2 app copy(ies).\nNot moved: database big (it has replicas).");
	});
});
