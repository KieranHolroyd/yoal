/**
 * The ClickHouse HTTP interface, as much of it as the studio needs: one statement per request,
 * results streamed line by line, and errors found wherever the server puts them.
 *
 * No client library: `@clickhouse/client` buffers or parses with its own types, and the protocol is
 * a POST. `fetch` in Bun applies backpressure to the socket, so a slow consumer never makes the
 * studio hold more than one chunk (measured: 6 MB RSS over a 10 GB result).
 */
import type { StudioTarget } from '../../driver.ts';
import { StudioError, type StudioErrorCode } from '../../protocol.ts';

/**
 * The format every result is asked for; a `FORMAT` clause in the statement overrides it. Each line
 * is an object with one key that says what it is: `meta`, `row`, `totals`, `progress`, `exception`.
 * So an error in the middle of a result cannot be mistaken for a row, nor a row for an error.
 */
export const ROW_FORMAT = 'JSONCompactEachRowWithProgress';

/** Longest single row accepted, so one row cannot fill the studio process (256 MB cgroup). */
const MAX_LINE_BYTES = 32 * 1_048_576;

const BASE_SETTINGS: Record<string, string> = {
	default_format: ROW_FORMAT,
	// Otherwise the server breaks the connection after an error in the middle of a result, and Bun
	// then drops what it had not handed over yet, which is the error itself.
	http_write_exception_in_output_format: '1',
	// Everything `JSON.parse` would round or refuse comes as a string.
	output_format_json_quote_64bit_integers: '1',
	output_format_json_quote_decimals: '1',
	output_format_json_quote_denormals: '1',
	output_format_decimal_trailing_zeros: '1',
	output_format_json_named_tuples_as_objects: '1',
	// The studio is on the same host as the server.
	enable_http_compression: '0',
	// A read whose client went away stops by itself; `kill` covers the rest.
	cancel_http_readonly_queries_on_client_close: '1',
};

export interface HttpRequest {
	sql: string;
	queryId: string;
	/** Query parameters by name. */
	params?: Record<string, string>;
	/** ClickHouse settings and URL parameters (`session_id`, `max_execution_time`…). */
	settings?: Record<string, string>;
	signal: AbortSignal;
}

/** A server error: `code` is ClickHouse's own number. */
export class ClickHouseError extends Error {
	constructor(
		readonly code: number,
		message: string,
	) {
		super(message);
		this.name = 'ClickHouseError';
	}
}

const EXCEPTION = /^Code: (\d+)\. ([\s\S]*)$/m;

/** The exception in a response body: `Code: <n>. DB::Exception: …`, as text or inside JSON output. */
export function parseException(body: string): ClickHouseError | null {
	const quoted = /"exception":\s*("(?:[^"\\]|\\.)*")\s*\}\s*$/.exec(body)?.[1];
	const match = EXCEPTION.exec(quoted ? (JSON.parse(quoted) as string) : body);
	if (!match) return null;
	const message = (match[2] ?? '')
		// Mid-stream errors are framed: `<length> <tag>\r\n__exception__`.
		.replace(/\r?\n\d+ [a-z]+\r?\n__exception__\s*$/, '')
		.replace(/\s*\(version [^()]*(?:\([^()]*\))?\)\s*$/, '')
		.replace(/^DB::Exception: /, '')
		.trim();
	return new ClickHouseError(Number(match[1]), message);
}

export class HttpClient {
	private readonly base: string;
	private readonly headers: Record<string, string>;
	private readonly tls: { ca?: string; rejectUnauthorized: boolean } | undefined;

	constructor(target: StudioTarget) {
		this.base = `${target.tls ? 'https' : 'http'}://${target.host}:${target.port}/`;
		this.headers = { 'X-ClickHouse-User': target.user, 'X-ClickHouse-Key': target.password };
		this.tls = target.tls ? (target.tls.caPem ? { ca: target.tls.caPem, rejectUnauthorized: true } : { rejectUnauthorized: false }) : undefined;
	}

	/** Send one statement. Resolves once the server starts answering; throws its error if it failed first. */
	async send(request: HttpRequest): Promise<Response> {
		const search = new URLSearchParams({ ...BASE_SETTINGS, ...request.settings, query_id: request.queryId });
		for (const [name, value] of Object.entries(request.params ?? {})) search.set(`param_${name}`, value);
		const response = await fetch(`${this.base}?${search}`, {
			method: 'POST',
			headers: this.headers,
			body: request.sql,
			signal: request.signal,
			// The plugin has its own statement timeout; Bun's idle timeout would cut a slow query.
			timeout: false,
			...(this.tls ? { tls: this.tls } : {}),
		} as RequestInit);
		if (response.ok) return response;
		const body = await response.text();
		throw parseException(body) ?? new ClickHouseError(0, body.trim().slice(0, 2_000) || `The server answered HTTP ${response.status}.`);
	}
}

/**
 * The lines of a response body, grouped by network chunk so the caller can batch rows without
 * waiting. Newlines inside values are escaped in every format the studio reads.
 */
export async function* lineChunks(body: ReadableStream<Uint8Array> | null): AsyncGenerator<Uint8Array[]> {
	if (!body) return;
	let pieces: Uint8Array[] = [];
	let pending = 0;
	for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
		const lines: Uint8Array[] = [];
		let start = 0;
		let newline = chunk.indexOf(0x0a);
		while (newline >= 0) {
			const tail = chunk.subarray(start, newline);
			lines.push(pieces.length > 0 ? Buffer.concat([...pieces, tail]) : tail);
			pieces = [];
			pending = 0;
			start = newline + 1;
			newline = chunk.indexOf(0x0a, start);
		}
		if (start < chunk.length) {
			pieces.push(chunk.subarray(start));
			pending += chunk.length - start;
			if (pending > MAX_LINE_BYTES)
				throw new StudioError('engine_error', `One row is larger than ${MAX_LINE_BYTES / 1_048_576} MB, which is more than the studio loads. Select fewer or shorter columns.`);
		}
		if (lines.length > 0) yield lines;
	}
	if (pieces.length > 0) yield [Buffer.concat(pieces)];
}

export function errorCode(code: number, readOnly: boolean): StudioErrorCode {
	switch (code) {
		case 164: // READONLY
			return 'read_only';
		case 497: // ACCESS_DENIED
			// The read-only account is refused by its grants before the setting is looked at.
			return readOnly ? 'read_only' : 'forbidden';
		case 159: // TIMEOUT_EXCEEDED
			return 'timeout';
		case 394: // QUERY_WAS_CANCELLED
			return 'cancelled';
		case 60: // UNKNOWN_TABLE
			return 'not_found';
		default:
			return 'engine_error';
	}
}

export function toStudio(error: unknown, readOnly: boolean): StudioError {
	if (error instanceof StudioError) return error;
	if (error instanceof ClickHouseError)
		return new StudioError(errorCode(error.code, readOnly), error.code ? `Code ${error.code}: ${error.message}` : error.message);
	if (error instanceof Error && error.name === 'AbortError') return new StudioError('cancelled', 'The query was cancelled.');
	return new StudioError('engine_error', `The connection to ClickHouse failed: ${error instanceof Error ? error.message : String(error)}`);
}
