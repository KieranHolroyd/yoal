import { describe, expect, test } from 'bun:test';
import { JournalTail, parseJournalCursor, recordUnits, type JournalChild } from './journal-tail.ts';

const SERIES = 'a9a9b471c1034913a668370953759601';
const cursor = (seq: number, series = SERIES): string => `s=${series};i=${seq.toString(16)};b=boot;m=1;t=2;x=3`;

function line(seq: number, fields: Record<string, string> = {}, series = SERIES): string {
	return JSON.stringify({
		__CURSOR: cursor(seq, series),
		__REALTIME_TIMESTAMP: String(1_700_000_000_000_000 + seq * 1000),
		PRIORITY: '6',
		MESSAGE: `line ${seq}`,
		_PID: '4242',
		_UID: '992',
		...fields,
	});
}

/** A follower whose output and exit the test drives; `line()` feeds lines synchronously. */
function harness(options: { maxEntriesPerStream?: number } = {}) {
	const spawned: string[][] = [];
	let exit: (code: number) => void = () => undefined;
	const tail = new JournalTail({
		journalctlPath: '/usr/bin/journalctl',
		restartMs: 5,
		...options,
		spawn: (argv) => {
			spawned.push(argv);
			const child: JournalChild = {
				stdout: new ReadableStream<Uint8Array>({ start() {} }),
				exited: new Promise<number>((resolve) => {
					exit = resolve;
				}),
				kill: () => exit(143),
			};
			return child;
		},
	});
	return { tail, spawned, exit: (code: number) => exit(code) };
}

const WLD = ['yoal-workload-wld_a.service'];
const unit = (name: string) => ({ _SYSTEMD_UNIT: name });

describe('cursor positions and unit matches', () => {
	test('parses the series and hex seqnum out of a cursor', () => {
		expect(parseJournalCursor(cursor(0x676d73))).toEqual({ series: SERIES, seq: 0x676d73 });
		expect(parseJournalCursor('s=9')).toBeNull();
		expect(parseJournalCursor('')).toBeNull();
	});

	test('matches the way journalctl -u does', () => {
		expect(recordUnits({ _SYSTEMD_UNIT: 'a.service' })).toEqual(['a.service']);
		// systemd's own "Started …" lines come from pid 1 with UNIT=.
		expect(recordUnits({ _SYSTEMD_UNIT: 'init.scope', _PID: '1', UNIT: 'a.service' })).toEqual(['init.scope', 'a.service']);
		expect(recordUnits({ _PID: '77', UNIT: 'a.service' })).toEqual([]);
		expect(recordUnits({ _UID: '0', OBJECT_SYSTEMD_UNIT: 'a.service' })).toEqual(['a.service']);
		expect(recordUnits({ _UID: '0', COREDUMP_UNIT: 'a.service', MESSAGE_ID: 'fc2e22bc6ee647b6b90729ab34a250b1' })).toEqual([
			'a.service',
		]);
	});
});

describe('JournalTail', () => {
	test('starts one follower that marks its start with the newest entry', () => {
		const h = harness();
		expect(h.tail.read(WLD, undefined, 200)).toBeNull();
		expect(h.spawned).toHaveLength(1);
		expect(h.spawned[0]).toContain('--follow');
		expect(h.spawned[0]).toContain('--lines=1');
		expect(h.tail.ready).toBe(false);
		h.tail.line(line(100, unit('caddy.service')));
		expect(h.tail.ready).toBe(true);
		// Another read does not start a second process.
		h.tail.read(WLD, undefined, 200);
		expect(h.spawned).toHaveLength(1);
	});

	test('after an anchoring fallback read, reads come from memory with nothing lost or repeated', () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(100));
		// First read: nothing buffered yet, so the caller reads journalctl (here: two old lines).
		expect(h.tail.read(WLD, undefined, 200)).toBeNull();
		const ticket = h.tail.begin(WLD);
		const fallback = {
			entries: [
				{ cursor: cursor(40), ts: 1, priority: 6, message: 'old 40' },
				{ cursor: cursor(90), ts: 2, priority: 6, message: 'old 90' },
			],
			nextCursor: cursor(90),
		};
		h.tail.anchor(ticket, fallback, true, false);
		// New lines arrive: one for the workload, one for an unrelated unit, one pid-1 line.
		h.tail.line(line(101, unit('yoal-workload-wld_a.service')));
		h.tail.line(line(102, unit('caddy.service')));
		h.tail.line(line(103, { _SYSTEMD_UNIT: 'init.scope', _PID: '1', UNIT: 'yoal-workload-wld_a.service' }));
		const next = h.tail.read(WLD, cursor(90), 200)!;
		expect(next.entries.map((entry) => entry.message)).toEqual(['line 101', 'line 103']);
		expect(next.nextCursor).toBe(cursor(103));
		// Nothing new: an empty answer that keeps the cursor, still without journalctl.
		expect(h.tail.read(WLD, cursor(103), 200)).toEqual({ entries: [], nextCursor: cursor(103) });
		h.tail.line(line(104, unit('yoal-workload-wld_a.service')));
		expect(h.tail.read(WLD, cursor(103), 200)!.entries.map((entry) => entry.message)).toEqual(['line 104']);
	});

	test('a quiet unit anchors on its old last line, not on the follower position', () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(1000));
		const ticket = h.tail.begin(WLD);
		// The unit last logged long before the follower started.
		h.tail.anchor(ticket, { entries: [{ cursor: cursor(7), ts: 1, priority: 6, message: 'x' }], nextCursor: cursor(7) }, true, true);
		expect(h.tail.read(WLD, cursor(7), 200)).toEqual({ entries: [], nextCursor: cursor(7) });
	});

	test('a unit that never logged is served from the start, cursor or not', () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(50));
		const ticket = h.tail.begin(WLD);
		h.tail.anchor(ticket, { entries: [], nextCursor: null }, true, false);
		expect(h.tail.read(WLD, undefined, 200)).toEqual({ entries: [], nextCursor: null });
		h.tail.line(line(51, unit('yoal-workload-wld_a.service')));
		expect(h.tail.read(WLD, undefined, 200)!.entries.map((entry) => entry.message)).toEqual(['line 51']);
	});

	test('falls back when it cannot prove completeness', () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(500));
		// A fallback cut short by its line limit does not anchor.
		const ticket = h.tail.begin(WLD);
		h.tail.anchor(ticket, { entries: [{ cursor: cursor(10), ts: 1, priority: 6, message: 'a' }], nextCursor: cursor(10) }, false, true);
		expect(h.tail.read(WLD, cursor(10), 200)).toBeNull();
		// A cursor from before the stream was registered.
		expect(h.tail.read(WLD, cursor(499), 200)).toBeNull();
		// At the registration point it is complete.
		expect(h.tail.read(WLD, cursor(500), 200)).toEqual({ entries: [], nextCursor: cursor(500) });
		// Another seqnum series, or a cursor without a position.
		expect(h.tail.read(WLD, cursor(600, 'ffff'), 200)).toBeNull();
		expect(h.tail.read(WLD, 's=9', 200)).toBeNull();
	});

	test('pages by the caller line limit and drops what the caller has stored', () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(10));
		h.tail.begin(WLD);
		for (let seq = 11; seq <= 15; seq += 1) h.tail.line(line(seq, unit('yoal-workload-wld_a.service')));
		const first = h.tail.read(WLD, cursor(10), 2)!;
		expect(first.entries.map((entry) => entry.message)).toEqual(['line 11', 'line 12']);
		const second = h.tail.read(WLD, first.nextCursor!, 2)!;
		expect(second.entries.map((entry) => entry.message)).toEqual(['line 13', 'line 14']);
		// The caller went back past what it said it had stored: no longer provable.
		expect(h.tail.read(WLD, cursor(11), 2)).toBeNull();
	});

	test('a full buffer evicts its oldest lines and raises its floor', () => {
		const h = harness({ maxEntriesPerStream: 3 });
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(10));
		h.tail.begin(WLD);
		for (let seq = 11; seq <= 15; seq += 1) h.tail.line(line(seq, unit('yoal-workload-wld_a.service')));
		expect(h.tail.read(WLD, cursor(10), 200)).toBeNull();
		expect(h.tail.read(WLD, cursor(12), 200)!.entries.map((entry) => entry.message)).toEqual(['line 13', 'line 14', 'line 15']);
	});

	test('glob units (the registry) match new units by pattern', () => {
		const h = harness();
		const registry = ['yoal-workload-reg_*.service'];
		h.tail.read(registry, undefined, 200);
		h.tail.line(line(1));
		h.tail.begin(registry);
		h.tail.line(line(2, unit('yoal-workload-reg_abc.service')));
		h.tail.line(line(3, unit('yoal-workload-wld_abc.service')));
		expect(h.tail.read(registry, cursor(1), 200)!.entries.map((entry) => entry.message)).toEqual(['line 2']);
	});

	test('a follower that exits forgets its buffers and restarts', async () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(10));
		h.tail.begin(WLD);
		h.exit(1);
		await Bun.sleep(1);
		expect(h.tail.ready).toBe(false);
		expect(h.tail.read(WLD, cursor(10), 200)).toBeNull();
		await Bun.sleep(20);
		expect(h.spawned).toHaveLength(2);
		h.tail.line(line(20));
		// The new follower has no proof for the old stream until it is anchored again.
		expect(h.tail.read(WLD, cursor(10), 200)).toBeNull();
		h.tail.close();
	});

	test('a new seqnum series restarts the follower', async () => {
		const h = harness();
		h.tail.read(WLD, undefined, 200);
		h.tail.line(line(10));
		h.tail.begin(WLD);
		h.tail.line(line(11, unit('yoal-workload-wld_a.service'), 'bbbb'));
		expect(h.tail.ready).toBe(false);
		expect(h.tail.read(WLD, cursor(10), 200)).toBeNull();
		await Bun.sleep(20);
		expect(h.spawned).toHaveLength(2);
		h.tail.close();
	});
});

describe('SystemdDriver with a journal follower', () => {
	test('only the first read of a unit spawns journalctl; the next ones come from memory', async () => {
		const { SystemdDriver } = await import('./systemd.ts');
		const h = harness();
		const calls: string[][] = [];
		const driver = new SystemdDriver({
			runner: {
				async run(argv) {
					calls.push(argv);
					return {
						code: 0,
						stdout: JSON.stringify({ __CURSOR: cursor(90), __REALTIME_TIMESTAMP: '1700000000000000', PRIORITY: '6', MESSAGE: 'old' }),
						stderr: '',
					};
				},
			},
			unitDir: '/tmp/yoal-jt/units',
			runtimeDir: '/tmp/yoal-jt/run',
			stateDir: '/tmp/yoal-jt/state',
			releaseDirs: ['/tmp/yoal-jt/releases'],
			bunPath: '/usr/local/bin/bun',
			journalTail: h.tail,
		});
		// The follower is not ready yet: plain journalctl.
		await driver.platformLogs('yoal-agent');
		h.tail.line(line(100));
		const first = await driver.platformLogs('yoal-agent');
		expect(first.entries.map((entry) => entry.message)).toEqual(['old']);
		const journalctlCalls = () => calls.filter((argv) => argv[0]?.endsWith('journalctl')).length;
		expect(journalctlCalls()).toBe(2);
		h.tail.line(line(101, unit('yoal-agent.service')));
		const next = await driver.platformLogs('yoal-agent', { cursor: first.nextCursor! });
		expect(next.entries.map((entry) => entry.message)).toEqual(['line 101']);
		for (let poll = 0; poll < 50; poll += 1)
			expect((await driver.platformLogs('yoal-agent', { cursor: next.nextCursor! })).entries).toEqual([]);
		expect(journalctlCalls()).toBe(2);
		h.tail.close();
	});
});
