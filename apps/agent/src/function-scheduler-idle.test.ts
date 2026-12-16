import { describe, expect, test } from 'bun:test';
import { desiredStateSchema, type DesiredState } from '@yoal/contracts';
import { parseUpstreamRequests } from './caddy.ts';
import { FunctionScheduler } from './function-scheduler.ts';

const SHA = 'a'.repeat(64);
const UPSTREAM = 'unix//run/yoal-workloads/prj_app.sock';

/** One socket-activated process app that scales to zero after 60 s (D121). */
function state(): DesiredState {
	return desiredStateSchema.parse({
		version: 1,
		nodeId: 'nod_1',
		agentVersion: '0.1.0',
		generatedAt: '2026-12-16T00:00:00.000Z',
		contentDomain: 'example.com',
		releases: [],
		routes: [],
		workloads: [
			{
				id: 'app',
				projectId: 'prj_app',
				projectSlug: 'app',
				deploymentId: 'dep_app',
				runtime: 'process',
				status: 'running',
				release: SHA,
				upstream: UPSTREAM,
				memoryMb: 256,
				cpus: 1,
				port: 3000,
				healthPath: '/health',
				socketActivation: true,
				activationVersion: 'b'.repeat(64),
				env: {},
				secrets: [],
				dataSizeMb: null,
				idleStopSeconds: 60,
			},
		],
	});
}

function scheduler(inFlight: () => Promise<Map<string, number>>) {
	const clock = { now: 0 };
	const stopped: string[] = [];
	const helper = {
		status: async () => ({ status: 'running' as const }),
		stop: async (id: string) => {
			stopped.push(id);
		},
		restart: async () => undefined,
	};
	const s = new FunctionScheduler({
		helper: helper as never,
		socketDir: '/run/yoal-workloads',
		statePath: null,
		now: () => clock.now,
		inFlight,
	});
	return { s, clock, stopped };
}

describe('idle stop keeps live connections (D476)', () => {
	const signal = new AbortController().signal;

	test('an open WebSocket keeps the app up; it stops once the connection closes and the window passes', async () => {
		let open = 1;
		const { s, clock, stopped } = scheduler(async () => new Map([[UPSTREAM, open]]));
		await s.tick(state(), signal); // first sight starts the idle clock
		clock.now = 120_000;
		await s.tick(state(), signal);
		expect(stopped).toEqual([]);
		// Closed now: the open connection counted as activity, so a full window must pass again.
		open = 0;
		clock.now = 150_000;
		await s.tick(state(), signal);
		expect(stopped).toEqual([]);
		clock.now = 181_000;
		await s.tick(state(), signal);
		expect(stopped).toEqual(['app']);
	});

	test('when Caddy cannot say, nothing is stopped', async () => {
		const { s, clock, stopped } = scheduler(async () => {
			throw new Error('admin socket gone');
		});
		await s.tick(state(), signal);
		clock.now = 120_000;
		await s.tick(state(), signal);
		expect(stopped).toEqual([]);
	});
});

describe('parseUpstreamRequests', () => {
	test('sums per address and skips malformed rows', () => {
		const parsed = parseUpstreamRequests([
			{ address: UPSTREAM, num_requests: 2, fails: 0 },
			{ address: '127.0.0.1:3000', num_requests: 0 },
			{ address: UPSTREAM, num_requests: 1 },
			{ address: 5 },
			null,
		]);
		expect(parsed.get(UPSTREAM)).toBe(3);
		expect(parsed.get('127.0.0.1:3000')).toBe(0);
		expect(parseUpstreamRequests({}).size).toBe(0);
	});
});
