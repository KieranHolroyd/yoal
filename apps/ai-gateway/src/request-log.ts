import { SEVERITY_NUMBER, type NodeLogBatch, type NodeLogRecord } from '@yoal/contracts';

/**
 * The gateway's logs (docs/AI.md §7.8).
 *
 * Two outputs, kept apart on purpose:
 *
 * - **Request lines for the org** that made the request, posted to the control plane
 *   (`POST /api/agent/log-records`, target `ai`) and read in the Logs Explorer as `ai:<serverId>`
 *   (the org's dedicated server that served it) or `ai:<orgId>` (everything else). Every failed
 *   request (4xx/5xx) is shipped with metadata only; successful ones only when the key's policy
 *   says `logging: metadata | full`, and request bodies only for `full` (AI17).
 * - **Operator lines** on stdout/stderr as one JSON object per line, which journald keeps and the
 *   platform unit drain ships as `unit:yoal-ai-gateway` (docs/LOGS.md §5, platform admins only):
 *   5xx answers, upstream errors, wake failures and the gateway's own trouble. They never carry
 *   request bodies, prompts or keys.
 *
 * Memory is bounded: past `maxBuffered` records the oldest are dropped and counted, and the count
 * rides the next batch for that target as `dropped`.
 */

export type GatewayLogTarget = Extract<NodeLogBatch['target'], { kind: 'ai' }>;

export type GatewayJournalLevel = 'info' | 'warn' | 'error';

export interface GatewayRequestLogOptions {
	/** Ships one batch; throws on failure (the batch is put back when `retry` is not false). */
	post?: (batch: NodeLogBatch) => Promise<void>;
	/** Where operator lines go; defaults to stdout (info) and stderr (warn/error). */
	write?: (level: GatewayJournalLevel, line: string) => void;
	maxBuffered?: number;
	now?: () => number;
}

interface Buffer {
	target: GatewayLogTarget;
	records: NodeLogRecord[];
	dropped: number;
}

/** The contract's per-batch cap (`nodeLogBatchSchema.records.max`). */
const RECORDS_PER_POST = 1_000;
const DEFAULT_MAX_BUFFERED = 5_000;
/** Attribute values are capped at 4 KiB by the contract. */
const ATTRIBUTE_MAX = 4_000;

export class GatewayRequestLog {
	private readonly buffers = new Map<string, Buffer>();
	private readonly postBatch: GatewayRequestLogOptions['post'];
	private readonly writeLine: (level: GatewayJournalLevel, line: string) => void;
	private readonly maxBuffered: number;
	private readonly now: () => number;
	private buffered = 0;
	private flushing: Promise<number> | null = null;

	constructor(options: GatewayRequestLogOptions = {}) {
		this.postBatch = options.post;
		this.writeLine =
			options.write ??
			((level, line) => {
				if (level === 'info') console.log(line);
				else console.error(line);
			});
		this.maxBuffered = options.maxBuffered ?? DEFAULT_MAX_BUFFERED;
		this.now = options.now ?? Date.now;
	}

	/** Records waiting to be shipped. */
	get pending(): number {
		return this.buffered;
	}

	/** Buffered records for one target (tests and the in-process debug view). */
	peek(target: GatewayLogTarget): readonly NodeLogRecord[] {
		return this.buffers.get(targetKey(target))?.records ?? [];
	}

	/** Queue one request line for the org. Never throws. */
	record(target: GatewayLogTarget, record: NodeLogRecord): void {
		const key = targetKey(target);
		let buffer = this.buffers.get(key);
		if (!buffer) {
			buffer = { target, records: [], dropped: 0 };
			this.buffers.set(key, buffer);
		}
		buffer.records.push(record);
		this.buffered += 1;
		while (this.buffered > this.maxBuffered) {
			// Drop from the fullest buffer, oldest first, so one noisy org cannot starve the rest.
			let fullest: Buffer | null = null;
			for (const candidate of this.buffers.values())
				if (!fullest || candidate.records.length > fullest.records.length) fullest = candidate;
			if (!fullest || fullest.records.length === 0) break;
			fullest.records.shift();
			fullest.dropped += 1;
			this.buffered -= 1;
		}
	}

	/** One operator line on the gateway's journal. Never throws. */
	journal(level: GatewayJournalLevel, event: string, fields: Record<string, unknown> = {}): void {
		try {
			const line: Record<string, unknown> = { ts: new Date(this.now()).toISOString(), level, event };
			for (const [key, value] of Object.entries(fields)) if (value !== undefined && value !== null) line[key] = value;
			this.writeLine(level, JSON.stringify(line));
		} catch {
			// Logging never breaks a request.
		}
	}

	/**
	 * Ship everything buffered, at most 1,000 records per POST. A failed POST puts its batch back
	 * (within the cap) and stops this pass; the next pass retries. Returns the records shipped.
	 */
	flush(): Promise<number> {
		if (this.flushing) return this.flushing;
		this.flushing = this.flushOnce().finally(() => {
			this.flushing = null;
		});
		return this.flushing;
	}

	private async flushOnce(): Promise<number> {
		if (!this.postBatch) return 0;
		let sent = 0;
		for (const [key, buffer] of [...this.buffers]) {
			while (buffer.records.length > 0 || buffer.dropped > 0) {
				const records = buffer.records.splice(0, RECORDS_PER_POST);
				const dropped = buffer.dropped;
				buffer.dropped = 0;
				this.buffered -= records.length;
				try {
					await this.postBatch({ target: buffer.target, records, dropped });
					sent += records.length;
				} catch (error) {
					const status = (error as { status?: number } | null)?.status ?? null;
					const retry = status === null || status === 408 || status === 429 || status >= 500;
					if (retry) {
						buffer.records.unshift(...records);
						buffer.dropped += dropped;
						this.buffered += records.length;
					}
					this.journal('warn', 'log_flush_failed', {
						status,
						records: records.length,
						kept: retry,
						error: error instanceof Error ? error.message : String(error),
					});
					if (retry) return sent;
					break;
				}
			}
			if (buffer.records.length === 0 && buffer.dropped === 0) this.buffers.delete(key);
		}
		return sent;
	}
}

function targetKey(target: GatewayLogTarget): string {
	return `${target.orgId}\u0000${target.serverId ?? ''}`;
}

/** Severity for an HTTP answer: 5xx error, 4xx warn, else info. */
export function severityForStatus(status: number): number {
	if (status >= 500) return SEVERITY_NUMBER.error;
	if (status >= 400) return SEVERITY_NUMBER.warn;
	return SEVERITY_NUMBER.info;
}

/** Trim a value to fit an attribute. */
export function clipAttribute(value: string, max = ATTRIBUTE_MAX): string {
	return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** A POST failure with its HTTP status, so `flush` can tell retryable from final. */
export class GatewayLogPostError extends Error {
	constructor(
		message: string,
		readonly status: number | null,
	) {
		super(message);
		this.name = 'GatewayLogPostError';
	}
}
