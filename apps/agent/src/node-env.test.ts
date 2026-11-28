import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesiredState } from '@yoal/contracts';
import { NodeEnvRunner, type NodeEnvResult } from './node-env.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function rig(payloadDigest = 'd'.repeat(64)) {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-node-env-'));
	dirs.push(dir);
	const applied: Array<{ digest: string; values: Record<string, string>; files?: Record<string, string> }> = [];
	let status: NodeEnvResult | null = null;
	let fetches = 0;
	const runner = new NodeEnvRunner({
		helper: {
			async applyAgentEnv(input) {
				applied.push(input);
				status = { digest: input.digest, outcome: 'pending', message: null, at: new Date().toISOString() };
				return status;
			},
			async agentEnvStatus() {
				return status;
			},
		},
		controlUrl: 'https://control.test',
		nodeToken: () => 'node-token',
		statePath: join(dir, 'node-env.json'),
		fetch: (async (url: string, init?: RequestInit) => {
			fetches += 1;
			expect(url).toBe('https://control.test/api/agent/node-env');
			expect((init?.headers as Record<string, string>).authorization).toBe('Bearer node-token');
			return new Response(JSON.stringify({ digest: payloadDigest, values: { YOAL_PIPELINE_MAX_JOBS: '4' }, files: {} }));
		}) as unknown as typeof fetch,
	});
	return { runner, applied, fetches: () => fetches, setStatus: (next: NodeEnvResult) => (status = next) };
}

const state = (digest?: string) => ({ ...(digest ? { nodeEnv: { digest } } : {}) }) as unknown as DesiredState;

describe('NodeEnvRunner', () => {
	test('does nothing while desired state has no nodeEnv', async () => {
		const { runner, applied, fetches } = rig();
		await runner.reconcile(state());
		expect(applied).toEqual([]);
		expect(fetches()).toBe(0);
		expect(await runner.report()).toBeUndefined();
	});

	test('applies a new digest once, and reports the helper’s outcome', async () => {
		const digest = 'd'.repeat(64);
		const { runner, applied, setStatus } = rig(digest);
		await runner.reconcile(state(digest));
		expect(applied).toEqual([{ digest, values: { YOAL_PIPELINE_MAX_JOBS: '4' }, files: {} }]);
		// Reverted or applied, the same digest is never tried again (no restart loop).
		await runner.reconcile(state(digest));
		expect(applied).toHaveLength(1);
		setStatus({ digest, outcome: 'reverted', message: 'did not start', at: '2026-11-28T12:00:00.000Z' });
		expect(await runner.report()).toMatchObject({ digest, outcome: 'reverted' });
	});

	test('waits for the next round when the control plane already has newer settings', async () => {
		const { runner, applied } = rig('e'.repeat(64));
		await runner.reconcile(state('d'.repeat(64)));
		expect(applied).toEqual([]);
	});
});
