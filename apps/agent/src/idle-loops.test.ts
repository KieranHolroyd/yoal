import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NodeLogBatch, NodeLogRecord, NodeOfflineDrillDesired } from '@yoal/contracts';
import { EdgeRequestLogs } from './edge-request-logs.ts';
import { readKubernetesComponent } from './kubernetes.ts';
import {
	LOG_RECORDS_INTERVAL_MS,
	LOG_RECORDS_PER_POST,
	LogRecordsPostError,
	NodeLogBatcher,
	runLogRecordsLoop,
} from './log-records.ts';
import { OFFLINE_DRILL_ACTIVE_SLEEP_MS, OfflineDrill, runOfflineDrillLoop } from './offline-drill.ts';
import { parseProcMeminfo, parseProcStatCpu } from './stats.ts';
import { StorageRequester } from './storage.ts';
import {
	AccessLogAggregator,
	AccessLogTailer,
	runTelemetryLoop,
	TELEMETRY_FLUSH_INTERVAL_MS,
	TELEMETRY_POLL_MAX_MS,
	TELEMETRY_POLL_MIN_MS,
	TELEMETRY_START_RETRY_MS,
	TelemetryClient,
} from './telemetry.ts';
import { WakeLatch } from './wake-latch.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-idle-loops-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Deterministic fake clock + sleep controller (zero real timer waits). */
function fakeClock(initialMs = 1_000_000) {
	let current = initialMs;
	const sleeps: number[] = [];
	let pendingSleep: {
		ms: number;
		signal: AbortSignal;
		resolve: () => void;
		onAbort: () => void;
	} | null = null;
	let waitForSleepResolve: (() => void) | null = null;

	const now = (): number => current;
	const advance = (ms: number): void => {
		current += ms;
	};
	const sleep = (ms: number, signal: AbortSignal): Promise<void> => {
		if (signal.aborted) return Promise.resolve();
		sleeps.push(ms);
		return new Promise<void>((resolve) => {
			const onAbort = (): void => {
				if (pendingSleep?.resolve === resolve) pendingSleep = null;
				resolve();
			};
			pendingSleep = { ms, signal, resolve, onAbort };
			signal.addEventListener('abort', onAbort, { once: true });
			if (waitForSleepResolve) {
				const notify = waitForSleepResolve;
				waitForSleepResolve = null;
				notify();
			}
		});
	};
	const waitUntilSleeping = async (): Promise<number> => {
		while (!pendingSleep) {
			await new Promise<void>((resolve) => {
				waitForSleepResolve = resolve;
			});
		}
		return pendingSleep.ms;
	};
	const stepSleep = async (advanceBy?: number): Promise<number> => {
		const ms = await waitUntilSleeping();
		const active = pendingSleep!;
		pendingSleep = null;
		active.signal.removeEventListener('abort', active.onAbort);
		current += advanceBy ?? ms;
		active.resolve();
		await flushMicrotasks();
		return ms;
	};

	return { now, advance, sleep, sleeps, waitUntilSleeping, stepSleep };
}

async function flushMicrotasks(rounds = 6): Promise<void> {
	for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function sampleRecord(body: string, ts = 1_000): NodeLogRecord {
	return {
		ts,
		source: 'access',
		severityNumber: 9,
		body,
		attributes: {},
		resource: {},
	};
}

describe('WakeLatch', () => {
	test('remembers a notify() that arrived before wait() and clears on abort', async () => {
		const latch = new WakeLatch();
		const controller = new AbortController();
		latch.notify();
		await latch.wait(controller.signal);

		let woke = false;
		const waiting = latch.wait(controller.signal).then(() => {
			woke = true;
		});
		await flushMicrotasks();
		expect(woke).toBe(false);
		latch.notify();
		await waiting;
		expect(woke).toBe(true);

		let aborted = false;
		const waitingAbort = latch.wait(controller.signal).then(() => {
			aborted = true;
		});
		await flushMicrotasks();
		expect(aborted).toBe(false);
		controller.abort();
		await waitingAbort;
		expect(aborted).toBe(true);
	});
});

describe('runOfflineDrillLoop (D500)', () => {
	test('parks with zero sleeps when idle, wakes immediately on arm(), and returns to parked on cancel', async () => {
		const clock = fakeClock(100_000);
		const drill = new OfflineDrill();
		const controller = new AbortController();
		let pollAnswer: NodeOfflineDrillDesired | null | undefined = { id: 'drl_1', endsAt: 130_000 };
		let polls = 0;
		const events: string[] = [];

		const loop = runOfflineDrillLoop(
			{
				drill,
				now: clock.now,
				sleep: clock.sleep,
				poll: async () => {
					polls += 1;
					return pollAnswer;
				},
				onStart: () => events.push('start'),
				onEnd: () => events.push('end'),
			},
			controller.signal,
		);

		// Idle: parked on waitForArm with zero sleeps and zero polls.
		await flushMicrotasks();
		expect(clock.sleeps).toEqual([]);
		expect(polls).toBe(0);
		expect(events).toEqual([]);

		// Arm a 30 s drill: wakes immediately, emits start, polls once, sleeps 1 s.
		expect(drill.arm({ id: 'drl_1', endsAt: 130_000 }, clock.now())).toBe(true);
		expect(await clock.waitUntilSleeping()).toBe(OFFLINE_DRILL_ACTIVE_SLEEP_MS);
		expect(events).toEqual(['start']);
		expect(polls).toBe(1);

		// For the next 4 s, sleeps 1 s each without re-polling (pollMs is 5 s).
		for (let i = 0; i < 4; i += 1) {
			expect(await clock.stepSleep()).toBe(OFFLINE_DRILL_ACTIVE_SLEEP_MS);
		}
		expect(polls).toBe(1);

		// At +5 s the cancel poll runs; control plane returns null -> ends immediately and parks.
		pollAnswer = null;
		expect(await clock.stepSleep()).toBe(OFFLINE_DRILL_ACTIVE_SLEEP_MS);
		expect(polls).toBe(2);
		expect(events).toEqual(['start', 'end']);
		const sleepCountAfterEnd = clock.sleeps.length;
		await flushMicrotasks();
		expect(clock.sleeps.length).toBe(sleepCountAfterEnd);

		controller.abort();
		await loop;
	});

	test('ends on endsAt when control plane is unreachable and clamps final active sleep', async () => {
		const clock = fakeClock(50_000);
		const drill = new OfflineDrill();
		const controller = new AbortController();
		const events: string[] = [];
		drill.arm({ id: 'drl_2', endsAt: 51_400 }, clock.now());

		const loop = runOfflineDrillLoop(
			{
				drill,
				now: clock.now,
				sleep: clock.sleep,
				poll: async () => {
					throw new Error('offline');
				},
				onStart: () => events.push('start'),
				onEnd: () => events.push('end'),
			},
			controller.signal,
		);

		expect(await clock.stepSleep()).toBe(1_000);
		expect(events).toEqual(['start']);
		// Only 400 ms left until endsAt: clamps the final sleep to 400 ms.
		expect(await clock.stepSleep()).toBe(400);
		expect(events).toEqual(['start', 'end']);
		expect(drill.active(clock.now())).toBe(false);

		controller.abort();
		await loop;
	});
});

describe('runTelemetryLoop and AccessLogTailer (D500)', () => {
	test('backs off up to 10 s when idle, clamps to 60 s flush, and resets to 1 s on activity', async () => {
		const clock = fakeClock(10_000);
		const controller = new AbortController();
		let active = false;
		let flushes = 0;
		const client = {
			ready: true,
			start: async () => undefined,
			poll: async () => active,
			flush: async () => {
				flushes += 1;
			},
		};

		const loop = runTelemetryLoop(
			{
				client,
				now: clock.now,
				sleep: clock.sleep,
			},
			controller.signal,
		);

		// Idle polls double from 1 s: 2 s, 4 s, 8 s, 10 s, 10 s, 10 s, 10 s, then clamped 6 s to hit 60 s flush.
		expect(await clock.stepSleep()).toBe(2_000);
		expect(await clock.stepSleep()).toBe(4_000);
		expect(await clock.stepSleep()).toBe(8_000);
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MAX_MS);
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MAX_MS);
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MAX_MS);
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MAX_MS);
		expect(flushes).toBe(0);
		// Elapsed so far: 2 + 4 + 8 + 40 = 54 s -> next sleep clamped to 6 s for the 60 s flush.
		expect(await clock.stepSleep()).toBe(TELEMETRY_FLUSH_INTERVAL_MS - 54_000);
		expect(flushes).toBe(1);

		// Activity arrives on the next poll -> resets immediately to 1 s.
		active = true;
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MAX_MS);
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MIN_MS);

		// Quiet again on the next poll -> finishes the pending 1 s sleep, then backs off 2 s -> 4 s.
		active = false;
		expect(await clock.stepSleep()).toBe(TELEMETRY_POLL_MIN_MS);
		expect(await clock.stepSleep()).toBe(2_000);
		expect(await clock.stepSleep()).toBe(4_000);

		controller.abort();
		await loop;
	});

	test('waits the full 10 s retry interval when access log is not ready yet', async () => {
		const clock = fakeClock(10_000);
		const controller = new AbortController();
		let starts = 0;
		let ready = false;
		const client = {
			get ready() {
				return ready;
			},
			start: async () => {
				starts += 1;
				if (starts < 2) throw new Error('ENOENT');
				ready = true;
			},
			poll: async () => false,
			flush: async () => undefined,
		};

		const loop = runTelemetryLoop({ client, now: clock.now, sleep: clock.sleep }, controller.signal);

		expect(await clock.waitUntilSleeping()).toBe(TELEMETRY_START_RETRY_MS);
		expect(starts).toBe(1);
		// Second attempt after the 10 s retry succeeds and enters normal poll/backoff.
		expect(await clock.stepSleep()).toBe(TELEMETRY_START_RETRY_MS);
		expect(starts).toBe(2);
		expect(await clock.stepSleep()).toBe(2_000);

		controller.abort();
		await loop;
	});

	test('AccessLogTailer skips unchanged stat (size + mtime) and returns true only on appended bytes', async () => {
		const logPath = join(dir, 'access.log');
		writeFileSync(logPath, '{"ts":1,"status":200,"size":10,"duration":0.01,"request":{"host":"a.test","uri":"/"}}\n');
		const agg = new AccessLogAggregator(() => 'prj_1', () => 120_000);
		const tailer = new AccessLogTailer(logPath, agg);
		await tailer.open(true);

		// Nothing appended yet -> unchanged stat -> returns false.
		expect(await tailer.poll()).toBe(false);
		expect(await tailer.poll()).toBe(false);
		expect(agg.hasBuckets).toBe(false);

		// Append one line -> returns true and aggregates it.
		appendFileSync(
			logPath,
			'{"ts":60,"status":200,"size":42,"duration":0.02,"request":{"host":"a.test","uri":"/ok"}}\n',
		);
		expect(await tailer.poll()).toBe(true);
		expect(agg.hasBuckets).toBe(true);

		// Subsequent poll with unchanged size and mtime returns false.
		expect(await tailer.poll()).toBe(false);

		// Truncate + write new shorter line -> reopens from offset 0 and returns true.
		writeFileSync(
			logPath,
			'{"ts":61,"status":201,"size":5,"duration":0.01,"request":{"host":"b.test","uri":"/x"}}\n',
		);
		expect(await tailer.poll()).toBe(true);
		expect(await tailer.poll()).toBe(false);
		await tailer.close();

		// Empty TelemetryClient.flush() is a no-op without calling fetch.
		const client = new TelemetryClient({
			controlUrl: 'http://127.0.0.1:1',
			nodeToken: 'tok',
			nodeId: 'n1',
			accessLogPath: logPath,
			resolveProject: () => 'prj_1',
			spoolDir: join(dir, 'spool'),
		});
		await client.start();
		await client.flush();
		expect(client.stats.batchesSent).toBe(0);
		await client.stop();
	});
});

describe('runLogRecordsLoop and NodeLogBatcher (D500)', () => {
	test('parks with zero sleeps while empty, coalesces for 2 s on trickle, and returns to parked', async () => {
		const clock = fakeClock(10_000);
		const controller = new AbortController();
		const posted: NodeLogBatch[] = [];
		const batcher = new NodeLogBatcher({
			now: clock.now,
			post: async (batch) => {
				posted.push(batch);
			},
		});

		const loop = runLogRecordsLoop({ batcher, sleep: clock.sleep }, controller.signal);

		// Idle: zero sleeps, zero POSTs.
		await flushMicrotasks();
		expect(clock.sleeps).toEqual([]);
		expect(posted).toEqual([]);

		// First record wakes the loop and enters the 2 s coalescing window.
		batcher.add({ kind: 'site', host: 'app.test' }, sampleRecord('first'));
		expect(await clock.waitUntilSleeping()).toBe(LOG_RECORDS_INTERVAL_MS);

		// Additional trickle records join the same window without waking early.
		batcher.add({ kind: 'site', host: 'app.test' }, sampleRecord('second'));
		expect(posted.length).toBe(0);

		// Window expires -> single POST with both records -> parks again.
		expect(await clock.stepSleep()).toBe(LOG_RECORDS_INTERVAL_MS);
		expect(posted.length).toBe(1);
		expect(posted[0]!.records.map((r) => r.body)).toEqual(['first', 'second']);
		const sleepCount = clock.sleeps.length;
		await flushMicrotasks();
		expect(clock.sleeps.length).toBe(sleepCount);

		controller.abort();
		await loop;
	});

	test('flushes immediately when a target fills LOG_RECORDS_PER_POST without waiting 2 s', async () => {
		const clock = fakeClock(10_000);
		const controller = new AbortController();
		const posted: NodeLogBatch[] = [];
		const batcher = new NodeLogBatcher({
			now: clock.now,
			post: async (batch) => {
				posted.push(batch);
			},
		});

		const loop = runLogRecordsLoop({ batcher, sleep: clock.sleep }, controller.signal);
		await flushMicrotasks();

		batcher.add({ kind: 'site', host: 'busy.test' }, sampleRecord('r0'));
		expect(await clock.waitUntilSleeping()).toBe(LOG_RECORDS_INTERVAL_MS);

		// Fill up to LOG_RECORDS_PER_POST during the coalescing window -> wakes and flushes immediately.
		const rest = Array.from({ length: LOG_RECORDS_PER_POST - 1 }, (_, i) => sampleRecord(`r${i + 1}`));
		batcher.add({ kind: 'site', host: 'busy.test' }, rest);
		await flushMicrotasks();

		expect(posted.length).toBe(1);
		expect(posted[0]!.records.length).toBe(LOG_RECORDS_PER_POST);
		expect(batcher.hasPending).toBe(false);

		controller.abort();
		await loop;
	});

	test('holds retry interval after a failed POST even when a target is full, and honours 404 routeMissing backoff', async () => {
		const clock = fakeClock(10_000);
		const controller = new AbortController();
		let mode: 'fail500' | 'fail404' | 'ok' = 'fail500';
		let attempts = 0;
		const batcher = new NodeLogBatcher({
			now: clock.now,
			post: async () => {
				attempts += 1;
				if (mode === 'fail500') throw new LogRecordsPostError('down', 503);
				if (mode === 'fail404') throw new LogRecordsPostError('no route', 404, true);
			},
		});

		const loop = runLogRecordsLoop({ batcher, sleep: clock.sleep }, controller.signal);
		await flushMicrotasks();

		// Full batch flushes immediately, fails with 503 -> must sleep full 2 s before retrying (no spin).
		const full = Array.from({ length: LOG_RECORDS_PER_POST }, (_, i) => sampleRecord(`f${i}`));
		batcher.add({ kind: 'site', host: 'retry.test' }, full);
		expect(await clock.waitUntilSleeping()).toBe(LOG_RECORDS_INTERVAL_MS);
		expect(attempts).toBe(1);

		// Retry succeeds after the 2 s wait.
		mode = 'ok';
		expect(await clock.stepSleep()).toBe(LOG_RECORDS_INTERVAL_MS);
		expect(attempts).toBe(2);
		expect(batcher.hasPending).toBe(false);

		// Route missing 404 sets 5-minute backoff and clears buffers.
		mode = 'fail404';
		batcher.add({ kind: 'site', host: 'old.test' }, full);
		await flushMicrotasks();
		expect(attempts).toBe(3);
		expect(batcher.backoffRemainingMs()).toBe(5 * 60_000);

		// New record during backoff sleeps the remaining backoff instead of spinning every 2 s.
		batcher.add({ kind: 'site', host: 'old.test' }, sampleRecord('later'));
		expect(await clock.waitUntilSleeping()).toBe(5 * 60_000);

		controller.abort();
		await loop;
	});
});

describe('idle allocation hot-spot optimisations', () => {
	test('parseProcStatCpu and parseProcMeminfo parse Linux /proc outputs accurately', () => {
		const cpu = parseProcStatCpu(
			'cpu  100 20 30 400 50 10 5 2 0 0\ncpu0 50 10 15 200 25 5 2 1 0 0\n',
		);
		expect(cpu).toEqual({ total: 617, idle: 450 });
		expect(parseProcStatCpu('intr 123\n')).toBeNull();

		const mem = parseProcMeminfo(
			'MemTotal:       16384000 kB\nMemFree:         2000000 kB\nMemAvailable:    8192000 kB\nBuffers:          100000 kB\n',
		);
		expect(mem).toEqual({
			total: 16_384_000 * 1024,
			used: (16_384_000 - 8_192_000) * 1024,
		});
		expect(parseProcMeminfo('MemTotal: 100 kB\n')).toBeNull();
	});

	test('StorageRequester.status() and readKubernetesComponent() cache unchanged files by stat', async () => {
		const storagePath = join(dir, 'storage.json');
		writeFileSync(
			storagePath,
			JSON.stringify({
				requested: { dataDir: '/var/lib/yoal', buildDir: '/var/lib/yoal/builds' },
				dataDir: '/var/lib/yoal',
				buildDir: '/var/lib/yoal/builds',
				status: 'applied',
				updatedAt: '2026-01-01T00:00:00.000Z',
			}),
		);
		const requester = new StorageRequester(storagePath, join(dir, 'storage.req'));
		const first = await requester.status();
		const second = await requester.status();
		expect(first).not.toBeNull();
		// Same cached object returned when file has not changed.
		expect(second).toBe(first);

		// Modify file with different size/mtime -> cache invalidates and re-reads.
		writeFileSync(
			storagePath,
			JSON.stringify({
				requested: { dataDir: '/mnt/data/yoal', buildDir: '/mnt/data/yoal/builds' },
				dataDir: '/mnt/data/yoal',
				buildDir: '/mnt/data/yoal/builds',
				status: 'applied',
				updatedAt: '2026-01-02T00:00:00.000Z',
			}),
		);
		const nextTime = new Date(Date.now() + 2_000);
		utimesSync(storagePath, nextTime, nextTime);
		const third = await requester.status();
		expect(third?.dataDir).toBe('/mnt/data/yoal');
		expect(third).not.toBe(first);

		const k8sPath = join(dir, 'k8s-installed.json');
		writeFileSync(
			k8sPath,
			JSON.stringify({ minors: ['1.31'], tiers: ['userns'], checkedAt: '2026-01-01T00:00:00.000Z' }),
		);
		const k1 = readKubernetesComponent(k8sPath);
		const k2 = readKubernetesComponent(k8sPath);
		expect(k1).not.toBeNull();
		expect(k2).toBe(k1);
		rmSync(k8sPath);
		expect(readKubernetesComponent(k8sPath)).toBeNull();
	});

	test('EdgeRequestLogs skips unknown hosts and sampled-out requests before hashing IP', () => {
		let hashes = 0;
		const batcher = new NodeLogBatcher({ post: async () => undefined });
		const edge = new EdgeRequestLogs({
			batcher,
			hashIp: () => {
				hashes += 1;
				return 'deadbeefdeadbeef';
			},
			knownHost: (host) => host === 'known.test',
			sampleRate: () => 0,
		});

		// Unknown host: skipped before hashing.
		edge.consume({
			ts: 1_700_000_000,
			status: 200,
			request: { host: 'scanner.invalid', uri: '/', client_ip: '1.2.3.4' },
		});
		// Sampled-out 200 on known host: skipped before hashing.
		edge.consume({
			ts: 1_700_000_000,
			status: 200,
			request: { host: 'known.test', uri: '/', client_ip: '1.2.3.4' },
		});
		expect(hashes).toBe(0);
		expect(edge.stats).toEqual({ seen: 2, shipped: 0, sampledOut: 1, skippedHosts: 1 });

		// 500 error on known host: always shipped and hashed.
		edge.consume({
			ts: 1_700_000_000,
			status: 500,
			request: { host: 'known.test', uri: '/boom', client_ip: '1.2.3.4' },
		});
		expect(hashes).toBe(1);
		expect(edge.stats).toEqual({ seen: 3, shipped: 1, sampledOut: 1, skippedHosts: 1 });
	});
});
