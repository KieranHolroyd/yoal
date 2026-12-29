/**
 * One studio session against ClickHouse. HTTP is stateless, so there is no connection to hold:
 * every statement is its own request with its own `query_id`, browsing never waits for a run, and
 * a query is stopped by dropping the request and killing that id.
 *
 * Read-only sessions send `readonly=2` with every request, under the read-only account: the
 * server then refuses writes, DDL and changing `readonly` itself, while `SETTINGS` clauses keep
 * working. A request holds exactly one statement, so nothing can slip in behind the setting.
 *
 * Statements of one run share an HTTP session, so `SET`, `USE` and temporary tables carry over
 * within the run and never beyond it.
 */
import type { RunOptions, SessionOptions, StudioSession, StudioTarget } from '../../driver.ts';
import {
	StudioError,
	type AlterResult,
	type ApplyResult,
	type BrowseQuery,
	type Cell,
	type Column,
	type ExplainResult,
	type ObjectDescription,
	type ObjectRef,
	type RowChange,
	type SchemaChange,
	type StudioEvent,
	type TreeNode,
	type TreePath,
} from '../../protocol.ts';
import { renderAlter } from './ddl.ts';
import { ClickHouseError, HttpClient, lineChunks, parseException, ROW_FORMAT, toStudio } from './http.ts';
import { buildBrowse, encodeCursor, quoteIdent, returnsRows, splitStatements, syntaxErrorPosition, type SqlQuery, type Statement, type TableMeta } from './sql.ts';
import { encodeCell, isNullable, kindOf, parseLine, splitTopLevel, withoutNullable } from './types.ts';

/** Rows per `rows` event (protocol maximum). */
const BATCH_ROWS = 500;
/** The server-side timeout is a backstop that fires this long after the client-side timer. */
const SERVER_TIMEOUT_GRACE_MS = 1_000;
const KILL_TIMEOUT_MS = 2_000;
/** Browse re-describes the table; a short cache keeps paging to one catalog round trip. */
const DESCRIBE_TTL_MS = 5_000;
/** How long the server keeps a run's HTTP session after its last statement. */
const HTTP_SESSION_SECONDS = 60;

const NOT_EDITABLE =
	'ClickHouse rows have no unique key, so they cannot be edited in place. Use INSERT, ALTER TABLE … UPDATE or DELETE FROM in a query.';

/** `StopReason` says why a statement was ended early. */
type StopReason = 'abort' | 'timeout';

interface CachedTable {
	at: number;
	table: TableMeta;
	description: ObjectDescription;
}

interface StreamOptions extends RunOptions {
	/** Yield a `columns` event. */
	columns: boolean;
	/** The statement answers with rows; otherwise wait for it to finish. */
	rows: boolean;
	readOnly: boolean;
	/** The statement has its own LIMIT just past `maxRows`: read on to the end, do not kill it. */
	bounded?: boolean;
	/** Values as JSON gave them, not cells: catalog reads must not be cut to a preview. */
	raw?: boolean;
}

/** One line of `ROW_FORMAT`. */
interface ResultLine {
	meta?: Array<{ name: unknown; type: string }>;
	row?: unknown[];
	totals?: unknown[];
	exception?: unknown;
}

/** What one statement produced, for its `result` event. */
interface Outcome {
	rows: number;
	truncated: boolean;
	written: number | null;
}

export class ClickHouseSession implements StudioSession {
	private readonly http: HttpClient;
	private readonly readOnly: boolean;
	private readonly statementTimeoutMs: number;
	private readonly tables = new Map<string, CachedTable>();
	private readonly active = new Set<AbortController>();
	private closed = false;

	private constructor(
		private readonly target: StudioTarget,
		options: SessionOptions,
	) {
		this.http = new HttpClient(target);
		this.readOnly = options.readOnly;
		this.statementTimeoutMs = options.limits.statementTimeoutMs;
	}

	static async open(target: StudioTarget, options: SessionOptions): Promise<ClickHouseSession> {
		const session = new ClickHouseSession(target, options);
		// Bad credentials fail the activation, not the first click.
		await session.select({ sql: 'SELECT 1', params: {} }, new AbortController().signal);
		return session;
	}

	// ------------------------------------------------------------ tree and describe

	async tree(path: TreePath, signal: AbortSignal): Promise<TreeNode[]> {
		this.assertOpen(signal);
		if (path.length > 0) return [];
		// `.inner.*` tables hold the rows of a materialized view, which is listed itself.
		const rows = await this.select<[string, string, string | null, string | null]>(
			{
				sql: `SELECT name, engine, total_rows, total_bytes FROM system.tables
					WHERE database = {db:String} AND NOT is_temporary AND NOT startsWith(name, '.inner') ORDER BY name`,
				params: { db: this.target.database },
			},
			signal,
		);
		return rows.map(([name, engine, total, bytes]) => ({
			path: [name],
			name,
			kind: objectKind(engine),
			hasChildren: false,
			browsable: true,
			detail: {
				type: engine,
				...(total === null ? {} : { rows: Number(total) }),
				...(bytes === null ? {} : { bytes: Number(bytes) }),
			},
		}));
	}

	async describe(object: ObjectRef, signal: AbortSignal): Promise<ObjectDescription> {
		this.assertOpen(signal);
		return (await this.table(object, signal, true)).description;
	}

	private async table(object: ObjectRef, signal: AbortSignal, fresh = false): Promise<CachedTable> {
		const [name] = object.path;
		if (object.path.length !== 1 || name === undefined) throw new StudioError('not_found', `No table or view ${object.path.join('.')}.`);
		const cached = this.tables.get(name);
		if (!fresh && cached && performance.now() - cached.at < DESCRIBE_TTL_MS) return cached;
		const loaded = await this.load(object, name, signal);
		this.tables.set(name, loaded);
		return loaded;
	}

	private async load(object: ObjectRef, name: string, signal: AbortSignal): Promise<CachedTable> {
		const params = { db: this.target.database, name };
		const [info, columns, indexes, ddl] = await Promise.all([
			this.select<[string, string | null, string | null, string, string, string]>(
				{
					sql: `SELECT engine, total_rows, total_bytes, sorting_key, primary_key, partition_key
						FROM system.tables WHERE database = {db:String} AND name = {name:String}`,
					params,
				},
				signal,
			),
			this.select<[string, string, string, string, number]>(
				{
					sql: `SELECT name, type, default_kind, default_expression, is_in_primary_key
						FROM system.columns WHERE database = {db:String} AND table = {name:String} ORDER BY position`,
					params,
				},
				signal,
			),
			// Optional extras: an account from an older node may not be allowed to read them.
			this.select<[string, string, string, string]>(
				{
					sql: `SELECT name, expr, type_full, granularity FROM system.data_skipping_indices
						WHERE database = {db:String} AND table = {name:String} ORDER BY name`,
					params,
				},
				signal,
			).catch(() => []),
			this.select<[string]>({ sql: `SHOW CREATE TABLE ${quoteIdent(name)}`, params: {} }, signal).catch(() => []),
		]);
		const [row] = info;
		if (!row) throw new StudioError('not_found', `No table or view ${name}.`);
		const [engine, total, bytes, sortingKey, primaryKey, partitionKey] = row;
		const table: TableMeta = {
			name,
			engine,
			sortingKey,
			columns: columns.map(([column, type, defaultKind, defaultExpression]) => ({
				name: column,
				type,
				kind: kindOf(type),
				nullable: isNullable(type),
				defaultKind,
				defaultExpression,
			})),
		};
		const inPrimaryKey = new Set(columns.filter((column) => Number(column[4]) === 1).map((column) => column[0]));
		const key = (label: string, expression: string, definition: string) =>
			expression ? [{ name: label, columns: splitTopLevel(expression), unique: false, definition }] : [];
		const description: ObjectDescription = {
			object,
			columns: table.columns.map(
				(column): Column => ({
					name: column.name,
					nativeType: withoutNullable(column.type),
					kind: column.kind,
					nullable: column.nullable,
					// Shown as a badge. It is not `primaryKey` below, which promises a unique row.
					key: inPrimaryKey.has(column.name) ? 'primary' : null,
					editable: false,
					default: column.defaultKind === '' ? null : column.defaultKind === 'DEFAULT' ? column.defaultExpression : `${column.defaultKind} ${column.defaultExpression}`,
				}),
			),
			primaryKey: null,
			indexes: [
				...key('ORDER BY', sortingKey, 'Sorting key: how rows are stored. Not unique.'),
				...(primaryKey === sortingKey ? [] : key('PRIMARY KEY', primaryKey, 'Sparse index: a prefix of the sorting key. Not unique.')),
				...key('PARTITION BY', partitionKey, 'Partition key'),
				...indexes.map(([index, expression, type, granularity]) => ({
					name: index,
					columns: splitTopLevel(expression),
					unique: false,
					definition: `${type} GRANULARITY ${granularity}`,
				})),
			],
			foreignKeys: [],
			...(ddl[0] ? { ddl: ddl[0][0] } : {}),
			estimate: {
				...(total === null ? {} : { rows: Number(total) }),
				...(bytes === null ? {} : { bytes: Number(bytes) }),
			},
			editable: false,
			reason: objectKind(engine) === 'table' ? NOT_EDITABLE : 'Views are not editable.',
		};
		return { at: performance.now(), table, description };
	}

	// ------------------------------------------------------------ browse

	async *browse(object: ObjectRef, query: BrowseQuery, signal: AbortSignal): AsyncIterable<StudioEvent> {
		this.assertOpen(signal);
		const started = performance.now();
		if (query.native !== undefined || query.type !== undefined)
			throw new StudioError('unsupported', 'ClickHouse browses with column filters, not a native filter.');
		const { table, description } = await this.table(object, signal);
		const plan = buildBrowse(table, query);
		const readable = new Set(plan.columns.map((column) => column.name));
		yield { t: 'columns', columns: description.columns.filter((column) => readable.has(column.name)) };
		let more = false;
		try {
			const outcome = yield* this.stream(plan, { maxRows: plan.limit, timeoutMs: this.statementTimeoutMs, columns: false, rows: true, readOnly: true, bounded: true }, signal);
			more = outcome.truncated;
		} catch (error) {
			throw toStudio(error, this.readOnly);
		}
		const estimate = description.estimate?.rows;
		yield {
			t: 'page',
			next: more ? encodeCursor(plan.offset + plan.limit) : null,
			...(estimate !== undefined ? { estimate } : {}),
		};
		yield { t: 'done', ms: Math.round(performance.now() - started), truncated: false };
	}

	// ------------------------------------------------------------ run

	async *run(input: string, options: RunOptions, signal: AbortSignal): AsyncIterable<StudioEvent> {
		this.assertOpen(signal);
		const started = performance.now();
		const statements = splitStatements(input);
		let truncated = false;
		// DDL in a run may change any table; describe again afterwards.
		this.tables.clear();
		const session: Record<string, string> =
			statements.length > 1 ? { session_id: crypto.randomUUID(), session_timeout: String(HTTP_SESSION_SECONDS) } : {};
		try {
			// The database normally goes with each request, which would undo a `USE`.
			const uses = statements.some((statement) => statement.keyword === 'USE');
			if (uses && statements.length > 1) await this.execute(`USE ${quoteIdent(this.target.database)}`, signal, options.timeoutMs, { ...session, database: '' });
			for (const statement of statements) {
				if (signal.aborted) throw new StudioError('cancelled', 'The query was cancelled.');
				try {
					const outcome = yield* this.stream(
						{ sql: statement.text, params: {}, settings: { ...session, ...(uses ? { database: '' } : {}) } },
						{ ...options, columns: true, rows: returnsRows(statement), readOnly: this.readOnly },
						signal,
					);
					truncated ||= outcome.truncated;
					yield {
						t: 'result',
						command: statement.keyword,
						...(returnsRows(statement) ? { affected: outcome.rows } : statement.keyword === 'INSERT' && outcome.written !== null ? { affected: outcome.written } : {}),
					};
				} catch (error) {
					if (signal.aborted) throw error;
					yield errorEvent(error, statement, this.readOnly);
					break;
				}
			}
			yield { t: 'done', ms: Math.round(performance.now() - started), truncated };
		} catch (error) {
			throw toStudio(error, this.readOnly);
		} finally {
			this.tables.clear();
		}
	}

	/**
	 * Run one statement and yield its rows. Ends early at `maxRows`, on abort and on timeout; every
	 * one of those, and a consumer that stops listening, also stops the query on the server.
	 */
	private async *stream(
		query: SqlQuery,
		options: StreamOptions,
		signal: AbortSignal,
	): AsyncGenerator<StudioEvent, Outcome> {
		const queryId = `yoal-studio-${crypto.randomUUID()}`;
		const controller = new AbortController();
		let stopped: StopReason | null = null;
		let killed: Promise<void> | null = null;
		// Stops at once even while this generator is suspended at a `yield`.
		const stop = (reason: StopReason | null) => {
			stopped ??= reason;
			controller.abort();
			killed ??= this.kill(queryId, reason === null);
		};
		const onAbort = () => stop('abort');
		signal.addEventListener('abort', onAbort, { once: true });
		if (signal.aborted) stop('abort');
		const timer = setTimeout(() => stop('timeout'), options.timeoutMs);
		this.active.add(controller);
		const outcome: Outcome = { rows: 0, truncated: false, written: null };
		let settled = false;
		try {
			const response = await this.http.send({
				sql: query.sql,
				params: query.params,
				queryId,
				signal: controller.signal,
				settings: {
					database: this.target.database,
					max_execution_time: String(Math.ceil((options.timeoutMs + SERVER_TIMEOUT_GRACE_MS) / 1_000)),
					...(options.readOnly ? { readonly: '2' } : {}),
					// A write is only reported once it finished, with its final row count.
					...(options.rows ? {} : { wait_end_of_query: '1' }),
					...query.settings,
				},
			});
			outcome.written = writtenRows(response);
			const json = (response.headers.get('x-clickhouse-format') ?? ROW_FORMAT) === ROW_FORMAT;
			let types: string[] | null = null;
			/** The start of an exception in the middle of the result, and everything after it. */
			let failure: string[] | null = null;
			try {
				for await (const lines of lineChunks(response.body)) {
					let batch: Cell[][] = [];
					for (const line of lines) {
						if (failure) {
							failure.push(decode(line));
							continue;
						}
						let values: unknown[];
						if (json) {
							if (line[0] !== 0x7b /* { */) {
								const text = decode(line);
								if (text.trim() !== '') failure = [text];
								continue;
							}
							const parsed = parseLine(line) as ResultLine;
							if (parsed.exception !== undefined) {
								failure = [decode(line)];
								continue;
							}
							if (parsed.meta) {
								types = parsed.meta.map((column) => column.type);
								if (options.columns)
									yield { t: 'columns', columns: parsed.meta.map(({ name, type }) => ({ name: String(name), nativeType: type, kind: kindOf(type) })) };
								continue;
							}
							// `WITH TOTALS` adds its line as the last row, as the server's plain formats do.
							const row = parsed.row ?? parsed.totals;
							if (!row) continue;
							values = row;
						} else {
							// Another `FORMAT`: show the server's text as it came, one line per row.
							if (isExceptionMarker(line)) {
								failure = [];
								continue;
							}
							if (!types) {
								types = ['String'];
								if (options.columns) yield { t: 'columns', columns: [{ name: 'output', nativeType: 'String', kind: 'text' }] };
							}
							values = [decode(line)];
						}
						if (outcome.rows + batch.length >= options.maxRows) {
							outcome.truncated = true;
							if (options.bounded) continue;
							break;
						}
						const columnTypes = types;
						batch.push(options.raw ? (values as Cell[]) : values.map((value, i) => encodeCell(columnTypes?.[i] ?? 'String', value)));
						if (batch.length === BATCH_ROWS) {
							outcome.rows += batch.length;
							yield { t: 'rows', rows: batch };
							batch = [];
						}
					}
					outcome.rows += batch.length;
					if (batch.length > 0) yield { t: 'rows', rows: batch };
					if (outcome.truncated && !options.bounded) break;
				}
			} catch (error) {
				// In a text `FORMAT` the server breaks the connection after an exception, so reading fails
				// too, and the message may be lost with it.
				if (stopped || (json && !failure)) throw error;
				if (!failure) throw new ClickHouseError(0, 'The server stopped in the middle of the result. Run the statement without FORMAT to see why.');
			}
			if (stopped) throw new Error('stopped');
			if (outcome.truncated && !options.bounded) {
				// Finished before the next statement of the run needs the same HTTP session.
				stop(null);
				await killed;
			} else if (failure) {
				settled = true;
				const text = failure.join('\n');
				throw parseException(text) ?? new ClickHouseError(0, text.slice(0, 2_000));
			}
			settled = true;
			return outcome;
		} catch (error) {
			if (error instanceof ClickHouseError) settled = true;
			if (stopped === null) throw error;
			settled = true;
			// Reported only once the server was told, so "cancelled" means it.
			await killed;
			if (stopped === 'abort') throw new StudioError('cancelled', 'The query was cancelled.');
			throw new StudioError('timeout', `The statement ran longer than ${formatSeconds(options.timeoutMs)} and was stopped.`);
		} finally {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
			this.active.delete(controller);
			// The consumer stopped early (closed tab, byte limit): the query may still be running.
			if (!settled) stop('abort');
		}
	}

	/** Stop a query on the server; `wait` until it is gone. Best effort: it may already be. */
	private async kill(queryId: string, wait: boolean): Promise<void> {
		try {
			const response = await this.http.send({
				sql: `KILL QUERY WHERE query_id = '${queryId}' ${wait ? 'SYNC' : 'ASYNC'}`,
				queryId: `yoal-studio-kill-${crypto.randomUUID()}`,
				signal: AbortSignal.timeout(KILL_TIMEOUT_MS),
			});
			await response.text();
		} catch {
			// The request is dropped either way, which stops a read, and `max_execution_time` the rest.
		}
	}

	// ------------------------------------------------------------ explain

	async explain(input: string, signal: AbortSignal): Promise<ExplainResult> {
		this.assertOpen(signal);
		const [statement, ...rest] = splitStatements(input);
		if (!statement || rest.length > 0) throw new StudioError('bad_request', 'EXPLAIN takes exactly one statement.');
		if (statement.keyword === 'EXPLAIN') throw new StudioError('bad_request', 'The statement is already an EXPLAIN. Run it instead.');
		// Plans only: ClickHouse never runs the statement for this. The JSON has Postgres's shape.
		const rows = await this.select<[string]>({ sql: `EXPLAIN PLAN json = 1, indexes = 1, description = 1 ${statement.text}`, params: {} }, signal);
		const text = rows.map(([line]) => line).join('\n');
		try {
			return { format: 'json', plan: JSON.parse(text) };
		} catch {
			return { format: 'text', plan: text };
		}
	}

	// ------------------------------------------------------------ apply and alter

	async apply(_object: ObjectRef, _changes: RowChange[], signal: AbortSignal): Promise<ApplyResult> {
		this.assertOpen(signal);
		if (this.readOnly) throw new StudioError('read_only', 'The session is read-only.');
		throw new StudioError('unsupported', NOT_EDITABLE);
	}

	/** One structure edit. ClickHouse has no transactional DDL, so statements run one by one. */
	async alter(change: SchemaChange, options: { dryRun: boolean }, signal: AbortSignal): Promise<AlterResult> {
		this.assertOpen(signal);
		if (this.readOnly) throw new StudioError('read_only', 'The session is read-only.');
		const table = 'object' in change ? (await this.table(change.object, signal, true)).table : null;
		const column = change.op === 'alter-column' ? table?.columns.find((candidate) => candidate.name === change.column) : undefined;
		const statements = renderAlter(change, { ...(table ? { engine: table.engine } : {}), ...(column ? { column } : {}) });
		if (options.dryRun) return { statements, applied: false };
		try {
			for (const [index, sql] of statements.entries()) {
				try {
					await this.execute(sql, signal, this.statementTimeoutMs);
				} catch (error) {
					const failure = toStudio(error, this.readOnly);
					const notes = [failure.message];
					// A column change rewrites the stored parts in the background, which a kill does not stop.
					if ((failure.code === 'timeout' || failure.code === 'cancelled') && sql.startsWith('ALTER TABLE'))
						notes.push('The change may still finish in the background: see system.mutations.');
					if (index > 0) notes.push(`These statements had already run and stay applied: ${statements.slice(0, index).join('; ')}`);
					throw new StudioError(failure.code, notes.join(' '));
				}
			}
			return { statements, applied: true };
		} finally {
			this.tables.clear();
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		for (const controller of this.active) controller.abort();
		this.active.clear();
	}

	// ------------------------------------------------------------ helpers

	/** A statement whose result does not matter. */
	private async execute(sql: string, signal: AbortSignal, timeoutMs: number, settings: Record<string, string> = {}): Promise<void> {
		const events = this.stream({ sql, params: {}, settings }, { maxRows: 1, timeoutMs, columns: false, rows: false, readOnly: this.readOnly }, signal);
		while (!(await events.next()).done);
	}

	/** All rows of a catalog query, as JSON values (64-bit integers are strings). */
	private async select<Row extends unknown[]>(query: SqlQuery, signal: AbortSignal): Promise<Row[]> {
		const rows: Row[] = [];
		try {
			const events = this.stream(query, { maxRows: Number.POSITIVE_INFINITY, timeoutMs: this.statementTimeoutMs, columns: false, rows: true, readOnly: true, raw: true }, signal);
			for await (const event of events) if (event.t === 'rows') rows.push(...(event.rows as unknown as Row[]));
		} catch (error) {
			throw toStudio(error, this.readOnly);
		}
		return rows;
	}

	private assertOpen(signal: AbortSignal): void {
		if (this.closed) throw new StudioError('unknown_session', 'The session is closed.');
		if (signal.aborted) throw new StudioError('cancelled', 'The request was cancelled.');
	}
}

function objectKind(engine: string): 'table' | 'view' | 'materialized-view' {
	if (engine === 'MaterializedView') return 'materialized-view';
	return engine.endsWith('View') ? 'view' : 'table';
}

function errorEvent(error: unknown, statement: Statement, readOnly: boolean): StudioEvent {
	const failure = toStudio(error, readOnly);
	const position = syntaxErrorPosition(statement, failure.message);
	return { t: 'error', code: failure.code, message: failure.message, ...(position ? { position } : {}) };
}

function writtenRows(response: Response): number | null {
	try {
		const summary = JSON.parse(response.headers.get('x-clickhouse-summary') ?? '') as { written_rows?: string };
		return summary.written_rows === undefined ? null : Number(summary.written_rows);
	} catch {
		return null;
	}
}

const loose = new TextDecoder();
const decode = (line: Uint8Array): string => loose.decode(line).replace(/\r$/, '');
const isExceptionMarker = (line: Uint8Array): boolean => line.length <= 14 && decode(line) === '__exception__';

function formatSeconds(ms: number): string {
	return ms % 1_000 === 0 ? `${ms / 1_000} s` : `${(ms / 1_000).toFixed(1)} s`;
}
