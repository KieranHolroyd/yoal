import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AiGatewayDesired } from '@yoal/contracts';
import { AiGatewayConfigSync } from './ai-gateway-sync.ts';

function desired(digest: string): AiGatewayDesired {
	return { host: 'ai.example.test', gatewayCount: 1, jwks: [], routes: [], directRoutes: [], providers: [], aliases: [], keys: [], digest };
}

function setup(failStarts = 0) {
	const calls: string[] = [];
	let failures = failStarts;
	const helper = {
		async aiGatewayStart() {
			calls.push('start');
			if (failures-- > 0) throw new Error('helper said 501');
		},
		async aiGatewayStop() {
			calls.push('stop');
		},
	};
	const statePath = join(mkdtempSync(join(tmpdir(), 'ai-gw-')), 'state.json');
	const sync = new AiGatewayConfigSync({ statePath, helper });
	return { sync, calls, statePath };
}

describe('AiGatewayConfigSync', () => {
	test('writes the state and starts the gateway once while desired state carries it', async () => {
		const { sync, calls, statePath } = setup();
		expect(await sync.apply(desired('a'.repeat(64)))).toBe(true);
		expect(JSON.parse(readFileSync(statePath, 'utf8')).host).toBe('ai.example.test');
		expect(await sync.apply(desired('a'.repeat(64)))).toBe(false);
		await sync.apply(desired('b'.repeat(64)));
		expect(calls).toEqual(['start']);
	});

	test('stops it when the gateway leaves desired state, and stops a leftover one after a restart', async () => {
		const { sync, calls } = setup();
		await sync.apply(desired('a'.repeat(64)));
		await sync.apply(null);
		await sync.apply(undefined);
		expect(calls).toEqual(['start', 'stop']);

		const fresh = setup();
		await fresh.sync.apply(null);
		await fresh.sync.apply(null);
		expect(fresh.calls).toEqual(['stop']);
	});

	test('retries a failed start on the next pull', async () => {
		const { sync, calls } = setup(1);
		await sync.apply(desired('a'.repeat(64)));
		await sync.apply(desired('a'.repeat(64)));
		await sync.apply(desired('a'.repeat(64)));
		expect(calls).toEqual(['start', 'start']);
	});
});
