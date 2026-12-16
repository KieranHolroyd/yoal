import { describe, expect, test } from 'bun:test';
import {
	desiredStateSchema,
	formatTaint,
	heartbeatSchema,
	nodeJoinSchema,
	nodeMaintenanceRequestSchema,
	parseLabelList,
	parseTaint,
	parseTaintList,
	parseToleration,
	platformRollbackRequestSchema,
	tolerates,
} from './index.ts';

describe('taints (D454)', () => {
	test('parse and format round-trip', () => {
		for (const text of ['gpu=true:NoSchedule', 'dedicated:PreferNoSchedule', 'edge-only:NoSchedule'])
			expect(formatTaint(parseTaint(text)!)).toBe(text);
		// The effect defaults to NoSchedule.
		expect(parseTaint('gpu=true')).toEqual({ key: 'gpu', value: 'true', effect: 'NoSchedule' });
	});

	test('bad taints are refused', () => {
		expect(parseTaint('gpu=true:NoExecute')).toBeNull();
		expect(parseTaint('=x')).toBeNull();
		expect(parseTaintList('a:NoSchedule, b=c:Bogus')).toBeNull();
	});

	test('a list keeps the last of a key + effect pair', () => {
		expect(parseTaintList('gpu=a, gpu=b\nspot:PreferNoSchedule')).toEqual([
			{ key: 'gpu', value: 'b', effect: 'NoSchedule' },
			{ key: 'spot', effect: 'PreferNoSchedule' },
		]);
	});

	test('tolerations match by key, then value and effect when given', () => {
		const taint = parseTaint('gpu=true:NoSchedule')!;
		expect(tolerates([parseToleration('gpu')!], taint)).toBe(true);
		expect(tolerates([parseToleration('gpu=true')!], taint)).toBe(true);
		expect(tolerates([parseToleration('gpu=true:NoSchedule')!], taint)).toBe(true);
		expect(tolerates([parseToleration('gpu=false')!], taint)).toBe(false);
		expect(tolerates([parseToleration('gpu:PreferNoSchedule')!], taint)).toBe(false);
		expect(tolerates(undefined, taint)).toBe(false);
	});
});

describe('labels at join (D454)', () => {
	test('key=value lists', () => {
		expect(parseLabelList('tier=bulk, example.com/rack=r12')).toEqual({ tier: 'bulk', 'example.com/rack': 'r12' });
		// yoal.io/ labels are derived by the platform, never set at join.
		expect(parseLabelList('yoal.io/arch=arm64')).toBeNull();
		expect(parseLabelList('')).toEqual({});
		expect(parseLabelList('novalue')).toBeNull();
	});

	test('the join body carries labels and taints; an old agent omits them', () => {
		const base = { token: 'x'.repeat(32), name: 'n1', mode: 'worker', agentVersion: '0.20.0' };
		const parsed = nodeJoinSchema.safeParse({ ...base, labels: { tier: 'bulk' }, taints: [{ key: 'gpu' }] });
		expect(parsed.success).toBe(true);
		if (parsed.success) expect(parsed.data.taints).toEqual([{ key: 'gpu', effect: 'NoSchedule' }]);
		const old = nodeJoinSchema.safeParse(base);
		expect(old.success).toBe(true);
		if (old.success) expect(old.data.taints).toBeUndefined();
	});
});

describe('maintenance (D452)', () => {
	test('a reason is required; the end time must carry an offset', () => {
		expect(nodeMaintenanceRequestSchema.safeParse({ reason: 'kernel' }).success).toBe(true);
		expect(nodeMaintenanceRequestSchema.safeParse({ reason: '' }).success).toBe(false);
		expect(nodeMaintenanceRequestSchema.safeParse({ reason: 'x', until: '2026-12-16T10:00:00Z' }).success).toBe(true);
		expect(nodeMaintenanceRequestSchema.safeParse({ reason: 'x', until: 'tomorrow' }).success).toBe(false);
	});
});

describe('platform rollback (D450)', () => {
	test('the request names a release version and defaults to keeping the database', () => {
		expect(platformRollbackRequestSchema.parse({ toVersion: '0.20.4' })).toEqual({ toVersion: '0.20.4', database: 'keep' });
		expect(platformRollbackRequestSchema.safeParse({ toVersion: 'latest' }).success).toBe(false);
		expect(platformRollbackRequestSchema.safeParse({ toVersion: '0.20.4', database: 'drop' }).success).toBe(false);
	});

	test('older agents and control planes ignore the new task and result fields', () => {
		// zod objects strip unknown keys: an old schema never sees them, a new one reads them.
		const task = { generation: 3, toVersion: '0.20.4', database: 'keep' as const };
		expect(desiredStateSchema.shape.controlRollback.parse(task)).toEqual(task);
		expect(desiredStateSchema.shape.controlRollback.parse(undefined)).toBeUndefined();
		const beat = heartbeatSchema.shape.controlRollbackResult.safeParse({ generation: 3, started: true });
		expect(beat.success).toBe(true);
	});
});
