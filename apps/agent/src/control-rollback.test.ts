import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DesiredState } from '@yoal/contracts';
import { ControlRollbackRunner } from './control-rollback.ts';

let dir: string;
let calls: Array<{ toVersion: string; database: string }>;
let refuse: string | null;

const state = (generation?: number) =>
	({ controlRollback: generation === undefined ? undefined : { generation, toVersion: '0.20.4', database: 'keep' } }) as DesiredState;

function runner() {
	return new ControlRollbackRunner({
		statePath: join(dir, 'control-rollback.json'),
		helper: {
			rollbackControlPlane: async (input) => {
				calls.push(input);
				if (refuse) throw new Error(refuse);
				return { unit: 'yoal-control-rollback-1' };
			},
		},
	});
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'yoal-agent-control-rollback-'));
	calls = [];
	refuse = null;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('control-plane rollback hand-off (D450)', () => {
	test('each generation reaches the helper once, and its result rides one heartbeat', async () => {
		const r = runner();
		await r.runOnce(state());
		expect(calls).toEqual([]);
		await r.runOnce(state(1));
		await r.runOnce(state(1));
		expect(calls).toEqual([{ toVersion: '0.20.4', database: 'keep' }]);
		const result = r.pendingResult();
		expect(result).toEqual({ generation: 1, started: true });
		await r.acknowledge(result);
		expect(r.pendingResult()).toBeNull();
		expect(JSON.parse(readFileSync(join(dir, 'control-rollback.json'), 'utf8'))).toMatchObject({ generation: 1, started: true, reported: true });
	});

	test('an agent restarted by the rollback never starts it again, but reports an unreported attempt', async () => {
		await runner().runOnce(state(2));
		const restarted = runner();
		await restarted.runOnce(state(2));
		expect(calls.length).toBe(1);
		expect(restarted.pendingResult()).toEqual({ generation: 2, started: true });
	});

	test("the helper's refusal is reported as a failure", async () => {
		refuse = 'helper POST /v1/control/rollback -> 409: there is no previous release to roll back to';
		const r = runner();
		await r.runOnce(state(3));
		expect(r.pendingResult()).toEqual({ generation: 3, started: false, error: refuse });
	});
});
