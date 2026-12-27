import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import {
	levelForPriority,
	parseLogLine,
	type DesiredState,
	type RuntimeLogBatch,
	type WorkloadDesired,
} from '@yoal/contracts';
import { HelperError, type HelperApi, type HelperLogEntry, type HelperLogResult } from './helper-client.ts';

const DEFAULT_INTERVAL_MS = 2_000;
const LINES_PER_READ = 200;
/** A busy workload gets this many full pages per tick (1000 lines per 2 s) before the next workload. */
const MAX_PAGES_PER_TICK = 5;
const LINES_PER_POST = 400;
const STATE_VERSION = 1;
/** Keep cursors for recently absent workloads (e.g. scaled-to-zero AI servers) without growing unboundedly. */
const MAX_CURSORS = 512;

export interface LogDrainOptions {
	helper: HelperApi;
	controlUrl: string;
	nodeToken: string;
	/** Optional JSON file persisting journald cursors across agent restarts. */
	statePath?: string;
	intervalMs?: number;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
	/** Test seam. */
	fetch?: typeof fetch;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/**
 * Runtime log drain (DESIGN §8). The agent does not run as root and never talks to journald
 * directly: it asks the helper for new entries after a cursor and forwards ordered batches to the
 * control plane. Cursors are only advanced after a successful POST, so a flaky link retries
 * instead of losing lines. When `statePath` is set, cursors are persisted atomically as an LRU
 * list so restarts and scaled-to-zero workloads resume after their last shipped line.
 */
export class WorkloadLogDrain {
	private readonly cursors = new Map<string, string>();
	private readonly warned = new Set<string>();
	private loaded = false;
	private batchUnsupported = false;
	private lastDesiredState: DesiredState | null = null;
	private cachedDesiredWorkloads: WorkloadDesired[] = [];
	private readonly helper: HelperApi;
	private readonly controlUrl: string;
	private readonly nodeToken: string;
	private readonly statePath: string | null;
	private readonly intervalMs: number;
	private readonly log: NonNullable<LogDrainOptions['log']>;
	private readonly doFetch: typeof fetch;
	private readonly doSleep: (ms: number, signal: AbortSignal) => Promise<void>;

	constructor(options: LogDrainOptions) {
		this.helper = options.helper;
		this.controlUrl = options.controlUrl.replace(/\/+$/, '');
		this.nodeToken = options.nodeToken;
		this.statePath = options.statePath ?? null;
		this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
		this.log = options.log ?? (() => undefined);
		this.doFetch = options.fetch ?? fetch;
		this.doSleep = options.sleep ?? sleep;
	}

	/** The current cursor for a workload (tests and diagnostics). */
	cursorFor(workloadId: string): string | null {
		return this.cursors.get(workloadId) ?? null;
	}

	async run(
		getState: () => DesiredState | null,
		signal: AbortSignal,
	): Promise<void> {
		while (!signal.aborted) {
			await this.drain(getState()).catch((error: unknown) => {
				this.log('warn', `Log drain failed: ${errorText(error)}`);
			});
			await this.doSleep(this.intervalMs, signal);
		}
	}

	/** Drain every workload currently placed on this node. Returns the number of lines stored. */
	async drain(state: DesiredState | null): Promise<number> {
		if (!state) return 0;
		await this.load();
		let desired: WorkloadDesired[];
		if (state === this.lastDesiredState) {
			desired = this.cachedDesiredWorkloads;
		} else {
			desired = state.workloads.filter((workload) => workload.status !== 'stopped');
			this.lastDesiredState = state;
			this.cachedDesiredWorkloads = desired;
		}

		let stored = 0;
		let dirty = false;
		try {
			// Batch all workloads into one helper IPC call on idle ticks (docs/IDLE-COST.md H6).
			// Older helpers that answer 404 fall back transparently to per-workload reads.
			if (!this.batchUnsupported && this.helper.logsBatch && desired.length > 1) {
				const cursors: Record<string, string | null> = {};
				for (const workload of desired) cursors[workload.id] = this.cursors.get(workload.id) ?? null;
				let batch: { results: Record<string, HelperLogResult>; errors: Record<string, string> } | null = null;
				try {
					batch = await this.helper.logsBatch(cursors, LINES_PER_READ);
				} catch (error) {
					if (error instanceof HelperError && error.status === 404) {
						this.batchUnsupported = true;
					} else {
						throw error;
					}
				}
				if (batch) {
					for (const workload of desired) {
						const err = batch.errors[workload.id];
						if (err !== undefined) {
							if (!this.warned.has(workload.id)) {
								this.warned.add(workload.id);
								this.log('warn', `Could not read logs for ${workload.projectSlug}: ${err}`);
							}
							continue;
						}
						this.warned.delete(workload.id);
						const first = batch.results[workload.id];
						if (!first) continue;
						try {
							const result = await this.drainOne(workload, first);
							stored += result.sent;
							if (result.cursorChanged) dirty = true;
						} catch (error) {
							this.log('warn', `Log drain failed for ${workload.projectSlug}: ${errorText(error)}`);
						}
					}
					return stored;
				}
			}

			for (const workload of desired) {
				try {
					const result = await this.drainOne(workload);
					stored += result.sent;
					if (result.cursorChanged) dirty = true;
				} catch (error) {
					// A transient failure keeps this workload's cursor; the others still ship this round.
					this.log('warn', `Log drain failed for ${workload.projectSlug}: ${errorText(error)}`);
				}
			}
		} finally {
			if (dirty) await this.save();
		}
		return stored;
	}

	private setCursor(workloadId: string, cursor: string): boolean {
		const previous = this.cursors.get(workloadId);
		if (previous === cursor) return false;
		// Refresh recency in insertion order and cap total retained cursors.
		this.cursors.delete(workloadId);
		this.cursors.set(workloadId, cursor);
		while (this.cursors.size > MAX_CURSORS) {
			const oldest = this.cursors.keys().next().value;
			if (oldest === undefined) break;
			this.cursors.delete(oldest);
		}
		return true;
	}

	private async load(): Promise<void> {
		if (this.loaded) return;
		this.loaded = true;
		if (!this.statePath) return;
		try {
			const parsed = JSON.parse(await fs.readFile(this.statePath, 'utf8')) as {
				version?: unknown;
				cursors?: unknown;
			};
			if (parsed && parsed.version === STATE_VERSION && Array.isArray(parsed.cursors)) {
				for (const entry of parsed.cursors) {
					if (
						Array.isArray(entry) &&
						entry.length === 2 &&
						typeof entry[0] === 'string' &&
						entry[0].length > 0 &&
						entry[0].length <= 256 &&
						typeof entry[1] === 'string' &&
						entry[1].length > 0 &&
						entry[1].length <= 512
					) {
						this.setCursor(entry[0], entry[1]);
					}
				}
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				this.log('warn', `Workload log cursors unreadable, starting from the journal tail: ${errorText(error)}`);
			}
		}
	}

	/** Write-then-rename so a crash mid-write never leaves a torn cursor file. */
	private async save(): Promise<void> {
		if (!this.statePath) return;
		await fs.mkdir(dirname(this.statePath), { recursive: true });
		const temp = `${this.statePath}.${process.pid}.tmp`;
		const payload = JSON.stringify({
			version: STATE_VERSION,
			cursors: Array.from(this.cursors.entries()),
		});
		await fs.writeFile(temp, `${payload}\n`, { mode: 0o600 });
		await fs.rename(temp, this.statePath);
	}

	private async drainOne(
		workload: WorkloadDesired,
		firstPage?: HelperLogResult,
	): Promise<{ sent: number; cursorChanged: boolean }> {
		let sent = 0;
		let cursorChanged = false;
		let dropped = 0;
		for (let page = 0; page < MAX_PAGES_PER_TICK; page += 1) {
			const cursor = this.cursors.get(workload.id);
			let result: HelperLogResult;
			if (page === 0 && firstPage) {
				result = firstPage;
			} else {
				try {
					result = await this.helper.logs(workload.id, {
						...(cursor ? { cursor } : {}),
						lines: LINES_PER_READ,
					});
				} catch (error) {
					// A missing unit or an old helper is expected in dev. Warn once per workload, not every 2 s.
					if (!this.warned.has(workload.id)) {
						this.warned.add(workload.id);
						this.log(
							'warn',
							`Could not read logs for ${workload.projectSlug}: ${errorText(error)}`,
						);
					}
					return { sent, cursorChanged };
				}
			}
			this.warned.delete(workload.id);
			if (result.entries.length === 0) {
				if (result.nextCursor && this.setCursor(workload.id, result.nextCursor)) cursorChanged = true;
				return { sent, cursorChanged };
			}

			// Stack traces and other multi-line output become one record (docs/LOGS.md §4.3 step 1).
			const lines = joinMultilineEntries(result.entries).map((entry) => {
				const parsed = parseJoinedLogMessage(entry.message);
				return {
					ts: parsed.ts ?? entry.ts,
					stream: (entry.priority <= 3 ? 'stderr' : 'stdout') as
						| 'stdout'
						| 'stderr',
					level: parsed.level ?? levelForPriority(entry.priority),
					message: parsed.message,
					...(parsed.attributes ? { attributes: parsed.attributes } : {}),
				};
			});

			for (let index = 0; index < lines.length; index += LINES_PER_POST) {
				const batch: RuntimeLogBatch = {
					workloadId: workload.id,
					lines: lines.slice(index, index + LINES_PER_POST),
					...(index + LINES_PER_POST >= lines.length && result.nextCursor
						? { cursor: result.nextCursor }
						: {}),
				};
				try {
					await this.post(batch);
				} catch (error) {
					// The control plane will never accept this batch (400/404/413...): drop it so it
					// cannot block the cursor forever. Transient failures still throw and retry.
					if (!isPermanentRejection(error)) throw error;
					dropped += batch.lines.length;
					continue;
				}
				sent += batch.lines.length;
			}
			if (dropped > 0) {
				this.log('warn', `Dropped ${dropped} log lines for ${workload.projectSlug}: rejected by the control plane`);
				dropped = 0;
			}
			if (result.nextCursor && this.setCursor(workload.id, result.nextCursor)) cursorChanged = true;
			// A short page means the journal is caught up; only a full page can have more behind it.
			if (result.entries.length < LINES_PER_READ) break;
		}
		return { sent, cursorChanged };
	}

	private async post(batch: RuntimeLogBatch): Promise<void> {
		const response = await this.doFetch(`${this.controlUrl}/api/agent/logs`, {
			method: 'POST',
			headers: {
				authorization: `Bearer ${this.nodeToken}`,
				'content-type': 'application/json',
			},
			body: JSON.stringify(batch),
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new LogPostError(
				response.status,
				`log drain -> ${response.status}${text ? `: ${text.slice(0, 300)}` : ''}`,
			);
		}
	}
}

class LogPostError extends Error {
	readonly status: number;

	constructor(status: number, message: string) {
		super(message);
		this.status = status;
	}
}

/** A 4xx the control plane will keep returning for this batch. Auth, timeout and rate limits are retried. */
function isPermanentRejection(error: unknown): boolean {
	if (!(error instanceof LogPostError)) return false;
	const { status } = error;
	return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 408 && status !== 429;
}

/** A joined record never exceeds the 16 KiB line cap the control plane stores. */
export const MULTILINE_MAX_CHARS = 16_384;
export const MULTILINE_MAX_LINES = 200;
/** A continuation more than this long after the previous line starts a new record. */
export const MULTILINE_GAP_MS = 1_000;

export interface MultilineOptions {
	maxChars?: number;
	maxLines?: number;
	gapMs?: number;
}

const TRACEBACK_HEADER = /^Traceback \(most recent call last\):\s*$/;
const INDENTED_LINE = /^[ \t]+\S/;
/** Python's banners between chained tracebacks. */
const PYTHON_CHAIN =
	/^(During handling of the above exception, another exception occurred:|The above exception was the direct cause of the following exception:)$/;
/** The last line of a Python traceback: `ValueError: boom`, `KeyboardInterrupt`, `pkg.Error: …`. */
const PYTHON_EXCEPTION_LINE = /^[A-Za-z_][\w.]*(: .*)?$/;

type MultilineVerdict = 'new' | 'join' | 'join-traceback' | 'end-traceback';

/**
 * Whether `line` continues the record before it (docs/LOGS.md §4.3 step 1). Continuations are
 * indented lines (stack frames: `\tat …`, `    at …`, `  File "…"`, `\t... 12 more`, source
 * excerpts), `Caused by: …`, a `Traceback (most recent call last):` header that follows an error
 * message, and, inside a Python traceback, the chained-exception banners and the final exception
 * line.
 */
export function classifyLogContinuation(line: string, inTraceback: boolean): MultilineVerdict {
	if (TRACEBACK_HEADER.test(line)) return 'join-traceback';
	if (INDENTED_LINE.test(line)) return 'join';
	if (line.startsWith('Caused by: ')) return 'join';
	if (inTraceback && PYTHON_CHAIN.test(line)) return 'join';
	if (inTraceback && PYTHON_EXCEPTION_LINE.test(line)) return 'end-traceback';
	return 'new';
}

interface PendingRecord {
	entry: HelperLogEntry;
	lines: string[];
	chars: number;
	lastTs: number;
	stderr: boolean;
	inTraceback: boolean;
}

/**
 * Join continuation lines to the previous line of the same unit and stream, in read order (only
 * the agent sees the exact journald order). A joined record keeps the first line's time, the most
 * severe priority and the last line's cursor. It is capped at `maxChars`/`maxLines` (16 KiB / 200
 * lines), and a line more than `gapMs` (1 s) after the previous one always starts a new record.
 * The batch end flushes: a trace split across two reads ships as two records. Pure.
 */
export function joinMultilineEntries(
	entries: readonly HelperLogEntry[],
	options: MultilineOptions = {},
): HelperLogEntry[] {
	const maxChars = options.maxChars ?? MULTILINE_MAX_CHARS;
	const maxLines = options.maxLines ?? MULTILINE_MAX_LINES;
	const gapMs = options.gapMs ?? MULTILINE_GAP_MS;
	const out: HelperLogEntry[] = [];
	let pending: PendingRecord | null = null;

	const flush = (): void => {
		if (!pending) return;
		out.push(
			pending.lines.length === 1
				? pending.entry
				: { ...pending.entry, message: pending.lines.join('\n') },
		);
		pending = null;
	};
	const start = (entry: HelperLogEntry, inTraceback: boolean): void => {
		pending = {
			entry: { ...entry },
			lines: [entry.message],
			chars: entry.message.length,
			lastTs: entry.ts,
			stderr: entry.priority <= 3,
			inTraceback,
		};
	};

	for (const entry of entries) {
		const current = pending as PendingRecord | null;
		const verdict = classifyLogContinuation(entry.message, current?.inTraceback ?? false);
		const joinable =
			current !== null &&
			verdict !== 'new' &&
			current.stderr === entry.priority <= 3 &&
			Math.abs(entry.ts - current.lastTs) <= gapMs &&
			current.lines.length < maxLines &&
			current.chars + 1 + entry.message.length <= maxChars;
		if (!joinable || !current) {
			flush();
			start(entry, verdict === 'join-traceback');
			continue;
		}
		current.lines.push(entry.message);
		current.chars += 1 + entry.message.length;
		current.lastTs = entry.ts;
		current.entry.cursor = entry.cursor;
		current.entry.priority = Math.min(current.entry.priority, entry.priority);
		if (verdict === 'join-traceback') current.inTraceback = true;
		else if (verdict === 'end-traceback') current.inTraceback = false;
	}
	flush();
	return out;
}

/**
 * `parseLogLine` for a possibly joined record: the first line carries the level, time and
 * envelope; the continuation lines are kept verbatim under the parsed message.
 */
export function parseJoinedLogMessage(message: string): ReturnType<typeof parseLogLine> {
	const newline = message.indexOf('\n');
	if (newline < 0) return parseLogLine(message);
	const parsed = parseLogLine(message.slice(0, newline));
	return { ...parsed, message: `${parsed.message}${message.slice(newline)}` };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const finish = (): void => {
			clearTimeout(timer);
			signal.removeEventListener('abort', finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal.addEventListener('abort', finish, { once: true });
	});
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
