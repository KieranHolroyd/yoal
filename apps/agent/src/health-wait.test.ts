import { describe, expect, test } from 'bun:test';
import { healthWaitSettings, workloadFingerprint } from './runtime.ts';
import type { WorkloadDesired } from '@yoal/contracts';

describe('per-app health settings (D381)', () => {
	test('fall back to the node timeout and the fixed interval', () => {
		expect(healthWaitSettings({}, 30_000)).toEqual({ timeoutMs: 30_000, intervalMs: 500 });
	});

	test("the app's own settings win", () => {
		expect(healthWaitSettings({ healthTimeoutSeconds: 120, healthIntervalSeconds: 3 }, 30_000)).toEqual({
			timeoutMs: 120_000,
			intervalMs: 3_000,
		});
	});

	test('changing them never restarts a copy', () => {
		const base = {
			id: 'wld_1',
			projectId: 'prj_1',
			projectSlug: 'app',
			deploymentId: 'dep_1',
			runtime: 'process',
			status: 'running',
			release: 'abc',
			upstream: 'unix//run/x.sock',
			memoryMb: 256,
			cpus: 1,
			port: 3000,
			healthPath: '/',
			socketActivation: true,
			activationVersion: 'a'.repeat(64),
			env: {},
			secrets: [],
			dataSizeMb: null,
		} as unknown as WorkloadDesired;
		expect(workloadFingerprint({ ...base, healthTimeoutSeconds: 90, healthIntervalSeconds: 2 })).toBe(workloadFingerprint(base));
	});
});
