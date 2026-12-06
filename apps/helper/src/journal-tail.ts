import type { HelperLogEntry, HelperLogResult } from './systemd.ts';

/**
 * One long-lived `journalctl -f` that serves the agent's log reads from memory (docs/LOGS.md §4).
 *
 * The agent drains every workload every 2 s and every platform unit every 5 s, each as its own
 * `journalctl -u … --after-cursor …`. Every one of those processes opens and maps every journal
 * file on the host before it can answer; on a node with a few GiB of journal that is ~20 ms of
 * CPU each, so a node with 20 workloads spent a quarter of a core just asking "anything new?".
 * One follower pays that open once and then costs only what is actually logged.
 *
 * Correctness never rests on the follower. A read is answered from memory only when the buffer
 * provably holds every matching entry after the caller's cursor; anything else (first read, a
 * cursor from before the follower started, a dead or restarted follower, an evicted buffer, a
 * different seqnum series) returns null and the caller runs the old journalctl read. The proof:
 *
 * - Journal entries carry a sequence number (`i=` in the cursor) that only grows within one
 *   seqnum series (`s=`). `journalctl -f` prints entries in that order.
 * - A stream is registered at follower position P (the last seqnum delivered). From then on every
 *   matching entry with a seqnum above P is buffered, so `floorSeq = P` and the buffer is
 *   complete above `floorSeq`.
 * - A fallback read that ran after registration and was not cut short by its line limit saw every
 *   matching entry up to the moment it ran, ending at seqnum T. Entries written after it have
 *   seqnums above the journal tail at that moment, which is at least P, so they are buffered;
 *   nothing matched between T and then. So `floorSeq` can drop to T.
 * - A read at cursor C ≥ floorSeq returns buffered entries above C. Entries the follower has not
 *   delivered yet (lag) are above everything returned, so the caller's next read picks them up.
 *
 * The caller's cursor only moves after its batch is stored, so a read at C also means everything
 * up to C is safe: those entries are dropped and `floorSeq` rises to C.
 */

export interface JournalChild {
	stdout: ReadableStream<Uint8Array>;
	exited: Promise<number>;
	kill(): void;
}

export interface JournalTailOptions {
	journalctlPath: string;
	/** Test seam: start the follower process. */
	spawn?: (argv: string[]) => JournalChild;
	log?: (level: 'info' | 'warn', message: string) => void;
	/** Per-stream bound while nobody reads (entries / message bytes). */
	maxEntriesPerStream?: number;
	maxBytesPerStream?: number;
	/** A stream nobody has read for this long is forgotten. */
	idleMs?: number;
	/** First restart delay after the follower exits; doubles up to `maxRestartMs`. */
	restartMs?: number;
	maxRestartMs?: number;
	now?: () => number;
}

/** The fields the follower asks for: the entry plus everything `journalctl -u` matches on. */
export const FOLLOW_FIELDS = [
	'__CURSOR',
	'__REALTIME_TIMESTAMP',
	'MESSAGE',
	'PRIORITY',
	'_SYSTEMD_UNIT',
	'UNIT',
	'_PID',
	'_UID',
	'COREDUMP_UNIT',
	'OBJECT_SYSTEMD_UNIT',
	'MESSAGE_ID',
] as const;

/** systemd-coredump's MESSAGE_ID, as `journalctl -u` matches it. */
const COREDUMP_MESSAGE_ID = 'fc2e22bc6ee647b6b90729ab34a250b1';

export interface JournalPosition {
	series: string;
	seq: number;
}

/** `s=<series>;i=<hex seqnum>;…` → position, or null for anything else. */
export function parseJournalCursor(cursor: string | null | undefined): JournalPosition | null {
	if (!cursor) return null;
	let series = '';
	let seq = Number.NaN;
	for (const part of cursor.split(';')) {
		if (part.startsWith('s=')) series = part.slice(2);
		else if (part.startsWith('i=')) seq = Number.parseInt(part.slice(2), 16);
	}
	if (!series || !Number.isSafeInteger(seq) || seq < 0) return null;
	return { series, seq };
}

/** The units one journal record belongs to, by the matches `journalctl -u` adds. */
export function recordUnits(record: Record<string, unknown>): string[] {
	const units: string[] = [];
	const text = (key: string): string | null => (typeof record[key] === 'string' ? (record[key] as string) : null);
	const systemdUnit = text('_SYSTEMD_UNIT');
	if (systemdUnit) units.push(systemdUnit);
	const pid = text('_PID');
	const uid = text('_UID');
	const unit = text('UNIT');
	if (unit && pid === '1') units.push(unit);
	const coredump = text('COREDUMP_UNIT');
	if (coredump && uid === '0' && text('MESSAGE_ID') === COREDUMP_MESSAGE_ID) units.push(coredump);
	const object = text('OBJECT_SYSTEMD_UNIT');
	if (object && uid === '0') units.push(object);
	return units;
}

/** `journalctl -u` patterns are shell globs; ours only ever use `*`. */
function unitMatcher(pattern: string): (unit: string) => boolean {
	if (!/[*?[]/.test(pattern)) return (unit) => unit === pattern;
	const source = pattern.replace(/[.+^${}()|\\\]]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.').replace(/\[/g, '\\[');
	const regex = new RegExp(`^${source}$`);
	return (unit) => regex.test(unit);
}

interface Buffered extends HelperLogEntry {
	seq: number;
	bytes: number;
}

interface Stream {
	key: string;
	matches: Array<(unit: string) => boolean>;
	/** Literal unit-name prefixes, for a cheap line prefilter before JSON.parse. */
	prefixes: string[];
	generation: number;
	/** Complete above this seqnum. */
	floorSeq: number;
	/** Complete from the start of the journal (an empty first read, nothing evicted since). */
	fromStart: boolean;
	entries: Buffered[];
	bytes: number;
	lastRead: number;
}

/** A stream a fallback read is about to anchor. */
export interface JournalTicket {
	stream: Stream;
	generation: number;
}

export class JournalTail {
	private readonly journalctlPath: string;
	private readonly spawn: (argv: string[]) => JournalChild;
	private readonly log: NonNullable<JournalTailOptions['log']>;
	private readonly maxEntries: number;
	private readonly maxBytes: number;
	private readonly idleMs: number;
	private readonly restartMs: number;
	private readonly maxRestartMs: number;
	private readonly now: () => number;

	private readonly streams = new Map<string, Stream>();
	private prefixes: string[] = [];
	private child: JournalChild | null = null;
	private generation = 0;
	/** Series and last delivered seqnum of the running follower; null until its first line. */
	private series: string | null = null;
	private delivered = -1;
	private restartDelay: number;
	private restartTimer: ReturnType<typeof setTimeout> | null = null;
	private closed = false;

	constructor(options: JournalTailOptions) {
		this.journalctlPath = options.journalctlPath;
		this.spawn = options.spawn ?? spawnJournal;
		this.log = options.log ?? (() => undefined);
		this.maxEntries = options.maxEntriesPerStream ?? 5_000;
		this.maxBytes = options.maxBytesPerStream ?? 4 * 1024 * 1024;
		this.idleMs = options.idleMs ?? 10 * 60_000;
		this.restartMs = options.restartMs ?? 1_000;
		this.maxRestartMs = options.maxRestartMs ?? 60_000;
		this.restartDelay = this.restartMs;
		this.now = options.now ?? Date.now;
	}

	/** Whether the follower is up and has reported its starting position. */
	get ready(): boolean {
		return this.child !== null && this.series !== null;
	}

	/**
	 * New entries for `units` after `cursor`, from memory, or null when the buffer cannot prove it
	 * has all of them (the caller then reads journalctl and calls `anchor`).
	 */
	read(units: readonly string[], cursor: string | undefined, lines: number): HelperLogResult | null {
		this.ensureStarted();
		if (!this.ready) return null;
		const stream = this.streams.get(streamKey(units));
		if (!stream || stream.generation !== this.generation) return null;
		stream.lastRead = this.now();
		const at = parseJournalCursor(cursor);
		if (!cursor) {
			// A first read is the newest `lines` entries; the buffer has them only if it holds at
			// least that many or holds everything the stream ever logged.
			if (!stream.fromStart && stream.entries.length < lines) return null;
			const entries = stream.entries.slice(-lines).map(publicEntry);
			return { entries, nextCursor: entries.at(-1)?.cursor ?? null };
		}
		if (!at || at.series !== this.series || at.seq < stream.floorSeq) return null;
		// Everything up to the caller's cursor is stored on their side.
		this.dropThrough(stream, at.seq);
		const entries = stream.entries.slice(0, lines).map(publicEntry);
		return { entries, nextCursor: entries.at(-1)?.cursor ?? cursor };
	}

	/**
	 * Register `units` before a fallback journalctl read, so the follower buffers from now on.
	 * Null while the follower is not ready (nothing to anchor).
	 */
	begin(units: readonly string[]): JournalTicket | null {
		this.ensureStarted();
		if (!this.ready) return null;
		this.gc();
		const key = streamKey(units);
		let stream = this.streams.get(key);
		if (!stream || stream.generation !== this.generation) {
			const patterns = [...new Set(units)];
			stream = {
				key,
				matches: patterns.map(unitMatcher),
				prefixes: patterns.map((pattern) => pattern.split(/[*?[]/)[0]!).filter(Boolean),
				generation: this.generation,
				floorSeq: this.delivered,
				fromStart: false,
				entries: [],
				bytes: 0,
				lastRead: this.now(),
			};
			this.streams.set(key, stream);
			this.refreshPrefixes();
		}
		stream.lastRead = this.now();
		return { stream, generation: this.generation };
	}

	/**
	 * After a fallback read that ran after `begin`: when it saw everything (`complete`), nothing
	 * matched between its last entry and the moment it ran, so the buffer is complete from there.
	 */
	anchor(ticket: JournalTicket | null, result: HelperLogResult, complete: boolean, hadCursor: boolean): void {
		if (!ticket || !complete) return;
		const { stream } = ticket;
		if (ticket.generation !== this.generation || this.streams.get(stream.key) !== stream) return;
		let last = -1;
		let series: string | null = null;
		for (const entry of result.entries) {
			const position = parseJournalCursor(entry.cursor);
			if (!position) return;
			series = position.series;
			if (position.seq > last) last = position.seq;
		}
		if (result.entries.length === 0) {
			if (!hadCursor) {
				// The unit has never logged: the buffer holds its whole history from here on.
				stream.fromStart = true;
				stream.floorSeq = -1;
				return;
			}
			const position = parseJournalCursor(result.nextCursor);
			if (!position) return;
			series = position.series;
			last = position.seq;
		}
		if (series !== this.series || last < 0) return;
		if (last < stream.floorSeq) stream.floorSeq = last;
		// Entries at or below the anchor are the caller's already.
		this.dropThrough(stream, last, false);
	}

	/** Stop the follower; later reads fall back to journalctl. */
	close(): void {
		this.closed = true;
		if (this.restartTimer) clearTimeout(this.restartTimer);
		this.restartTimer = null;
		this.stopChild();
	}

	// ------------------------------------------------------------------ follower

	private ensureStarted(): void {
		if (this.closed || this.child || this.restartTimer) return;
		this.start();
	}

	private start(): void {
		this.generation += 1;
		this.series = null;
		this.delivered = -1;
		// Buffers from an older follower may have a gap behind them; streams re-register.
		this.streams.clear();
		this.refreshPrefixes();
		let child: JournalChild;
		try {
			child = this.spawn([
				this.journalctlPath,
				'--follow',
				'--lines=1',
				'--no-pager',
				'--output=json',
				`--output-fields=${FOLLOW_FIELDS.join(',')}`,
			]);
		} catch (error) {
			this.log('warn', `journal follower failed to start: ${errorText(error)}`);
			this.scheduleRestart();
			return;
		}
		this.child = child;
		const generation = this.generation;
		void this.consume(child, generation).catch((error: unknown) => {
			if (generation === this.generation) this.log('warn', `journal follower read failed: ${errorText(error)}`);
		});
		void child.exited.then((code) => {
			if (generation !== this.generation || this.child !== child) return;
			this.child = null;
			this.series = null;
			this.streams.clear();
			if (!this.closed) {
				this.log('warn', `journal follower exited (${code}); reads use journalctl until it restarts`);
				this.scheduleRestart();
			}
		});
	}

	private scheduleRestart(): void {
		if (this.closed || this.restartTimer) return;
		const delay = this.restartDelay;
		this.restartDelay = Math.min(this.restartDelay * 2, this.maxRestartMs);
		this.restartTimer = setTimeout(() => {
			this.restartTimer = null;
			if (!this.closed && !this.child) this.start();
		}, delay);
		(this.restartTimer as { unref?: () => void }).unref?.();
	}

	private stopChild(): void {
		const child = this.child;
		this.child = null;
		this.series = null;
		this.generation += 1;
		this.streams.clear();
		try {
			child?.kill();
		} catch {
			// already gone
		}
	}

	private async consume(child: JournalChild, generation: number): Promise<void> {
		const decoder = new TextDecoder();
		let pending = '';
		for await (const chunk of child.stdout) {
			if (generation !== this.generation) return;
			pending += decoder.decode(chunk, { stream: true });
			let newline = pending.indexOf('\n');
			if (newline < 0) continue;
			let start = 0;
			while (newline >= 0) {
				this.line(pending.slice(start, newline), generation);
				start = newline + 1;
				newline = pending.indexOf('\n', start);
			}
			pending = pending.slice(start);
		}
		if (pending.trim() && generation === this.generation) this.line(pending, generation);
	}

	/** One JSON line from the follower. */
	line(text: string, generation = this.generation): void {
		if (generation !== this.generation || !text) return;
		// Cheap position read straight from the cursor, so unrelated lines skip JSON.parse.
		const cursorAt = text.indexOf('"__CURSOR":"');
		if (cursorAt < 0) return;
		const cursorEnd = text.indexOf('"', cursorAt + 12);
		const position = parseJournalCursor(text.slice(cursorAt + 12, cursorEnd));
		if (!position) return;
		if (this.series === null) {
			// The first line is the newest entry when the follower started: coverage begins after it.
			this.series = position.series;
			this.delivered = position.seq;
			this.restartDelay = this.restartMs;
			return;
		}
		if (position.series !== this.series) {
			// A new seqnum series (journald state reset): nothing proves continuity any more.
			this.log('warn', 'journal seqnum series changed; restarting the follower');
			this.stopChild();
			this.scheduleRestart();
			return;
		}
		if (position.seq <= this.delivered) return;
		this.delivered = position.seq;
		if (this.streams.size === 0) return;
		if (!this.prefixes.some((prefix) => text.includes(prefix))) return;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(text) as Record<string, unknown>;
		} catch {
			return;
		}
		const units = recordUnits(record);
		if (units.length === 0) return;
		let entry: Buffered | null = null;
		for (const stream of this.streams.values()) {
			if (!units.some((unit) => stream.matches.some((match) => match(unit)))) continue;
			entry ??= toBuffered(record, position.seq);
			if (!entry) return;
			stream.entries.push(entry);
			stream.bytes += entry.bytes;
			this.bound(stream);
		}
	}

	// ------------------------------------------------------------------ buffers

	private dropThrough(stream: Stream, seq: number, raiseFloor = true): void {
		let drop = 0;
		while (drop < stream.entries.length && stream.entries[drop]!.seq <= seq) {
			stream.bytes -= stream.entries[drop]!.bytes;
			drop += 1;
		}
		if (drop > 0) stream.entries.splice(0, drop);
		if (raiseFloor && seq > stream.floorSeq) {
			stream.floorSeq = seq;
			stream.fromStart = false;
		}
	}

	/** Keep an unread stream bounded; the oldest entries go and the floor rises past them. */
	private bound(stream: Stream): void {
		if (stream.entries.length <= this.maxEntries && stream.bytes <= this.maxBytes) return;
		let drop = 0;
		let floor = stream.floorSeq;
		while (
			drop < stream.entries.length &&
			(stream.entries.length - drop > this.maxEntries || stream.bytes > this.maxBytes)
		) {
			const entry = stream.entries[drop]!;
			stream.bytes -= entry.bytes;
			floor = Math.max(floor, entry.seq);
			drop += 1;
		}
		stream.entries.splice(0, drop);
		stream.floorSeq = floor;
		stream.fromStart = false;
	}

	private gc(): void {
		const cutoff = this.now() - this.idleMs;
		let removed = false;
		for (const [key, stream] of this.streams)
			if (stream.lastRead < cutoff) {
				this.streams.delete(key);
				removed = true;
			}
		if (removed) this.refreshPrefixes();
	}

	private refreshPrefixes(): void {
		const prefixes = new Set<string>();
		for (const stream of this.streams.values()) for (const prefix of stream.prefixes) prefixes.add(prefix);
		this.prefixes = [...prefixes];
	}
}

function streamKey(units: readonly string[]): string {
	return [...new Set(units)].sort().join('\n');
}

function publicEntry(entry: Buffered): HelperLogEntry {
	return { cursor: entry.cursor, ts: entry.ts, priority: entry.priority, message: entry.message };
}

/** The same mapping as the journalctl read (`toLogEntry` in systemd.ts). */
function toBuffered(record: Record<string, unknown>, seq: number): Buffered | null {
	const cursor = typeof record.__CURSOR === 'string' ? record.__CURSOR : '';
	if (!cursor) return null;
	const micros = Number(record.__REALTIME_TIMESTAMP ?? 0);
	const ts = Number.isFinite(micros) && micros > 0 ? Math.floor(micros / 1000) : Date.now();
	const priorityRaw = Number(record.PRIORITY ?? 6);
	const priority = Number.isInteger(priorityRaw) ? Math.max(0, Math.min(priorityRaw, 7)) : 6;
	const message = journalMessage(record.MESSAGE);
	if (!message) return null;
	return { cursor, ts, priority, message, seq, bytes: message.length + cursor.length + 64 };
}

export function journalMessage(value: unknown): string {
	if (typeof value === 'string') return value.slice(0, 16_384);
	if (Array.isArray(value)) {
		try {
			return new TextDecoder().decode(Uint8Array.from(value as number[])).slice(0, 16_384);
		} catch {
			return '';
		}
	}
	return '';
}

function spawnJournal(argv: string[]): JournalChild {
	const child = Bun.spawn(argv, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' });
	return {
		stdout: child.stdout as ReadableStream<Uint8Array>,
		exited: child.exited,
		kill: () => child.kill(),
	};
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
