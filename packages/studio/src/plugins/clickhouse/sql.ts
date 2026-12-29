/**
 * Pure SQL helpers for the ClickHouse plugin: the statement splitter for `run`, and SQL for
 * `browse`. Nothing here touches the network, so all of it is unit-tested.
 *
 * Identifiers are only ever names the catalog returned, backtick-quoted. Values are always
 * `{name:Type}` query parameters, substituted by the server.
 */
import { cellToParam, isTagged } from '../../cells.ts';
import { StudioError, type BrowseQuery, type Cell, type CellKind, type FilterOp } from '../../protocol.ts';
import { innerType, timeZoneOf } from './types.ts';

// ---------------------------------------------------------------- quoting

export function quoteIdent(name: string): string {
	if (name.length === 0 || name.includes('\u0000'))
		throw new StudioError('bad_request', 'An identifier must be non-empty and contain no NUL character.');
	return `\`${name.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\``;
}

/** A string literal, for the few places that take no query parameter (DDL). */
export function stringLiteral(value: string): string {
	if (value.includes('\u0000')) throw new StudioError('bad_request', 'A value cannot contain a NUL character.');
	return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

// ---------------------------------------------------------------- statements

export interface Statement {
	text: string;
	/** Offset of `text` in the original input (0-based). */
	offset: number;
	/** Upper-cased first word, or `SQL` when it does not start with one. */
	keyword: string;
}

/** Where the comment, string or quoted name starting at `i` ends, or `i` when none starts there. */
function skip(input: string, i: number): { end: number; comment: boolean } {
	const char = input[i];
	const next = input[i + 1];
	const n = input.length;
	if ((char === '-' && next === '-') || (char === '#' && (next === ' ' || next === '!'))) {
		const newline = input.indexOf('\n', i);
		return { end: newline < 0 ? n : newline + 1, comment: true };
	}
	if (char === '/' && next === '*') {
		const close = input.indexOf('*/', i + 2);
		return { end: close < 0 ? n : close + 2, comment: true };
	}
	if (char === "'" || char === '"' || char === '`') {
		let at = i + 1;
		// A doubled quote closes and reopens, which gives the same end.
		while (at < n && input[at] !== char) at += input[at] === '\\' ? 2 : 1;
		return { end: Math.min(at + 1, n), comment: false };
	}
	if (char === '$') {
		// Heredoc: $tag$ … $tag$
		const tag = /^\$[A-Za-z0-9_]*\$/.exec(input.slice(i, i + 130))?.[0];
		const close = tag ? input.indexOf(tag, i + tag.length) : -1;
		if (tag && close >= 0) return { end: close + tag.length, comment: false };
	}
	return { end: i, comment: false };
}

/** Split `input` on top-level `;`: the HTTP interface runs one statement per request. */
export function splitStatements(input: string): Statement[] {
	const statements: Statement[] = [];
	let first = -1;
	let last = -1;
	const flush = () => {
		if (first >= 0) {
			const text = input.slice(first, last);
			const keyword = /^\(*\s*([A-Za-z]+)/.exec(text)?.[1]?.toUpperCase() ?? 'SQL';
			statements.push({ text, offset: first, keyword });
		}
		first = -1;
	};
	let i = 0;
	while (i < input.length) {
		const { end, comment } = skip(input, i);
		const stop = end > i ? end : i + 1;
		if (end === i && input[i] === ';') flush();
		else if (!comment && (end > i || !/\s/.test(input[i] as string))) {
			if (first < 0) first = i;
			last = stop;
		}
		i = stop;
	}
	flush();
	return statements;
}

/** Statements that answer with rows, and so are streamed rather than awaited. */
const READS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN', 'EXISTS', 'CHECK', 'FROM', 'VALUES', 'SQL']);

export function returnsRows(statement: Statement): boolean {
	return READS.has(statement.keyword);
}

// ---------------------------------------------------------------- tables and parameters

export interface ColumnMeta {
	name: string;
	/** The full type, `Nullable(…)` included. */
	type: string;
	kind: CellKind;
	nullable: boolean;
	/** `DEFAULT`, `MATERIALIZED`, `ALIAS`, `EPHEMERAL` or empty. */
	defaultKind: string;
	defaultExpression: string;
}

export interface TableMeta {
	name: string;
	engine: string;
	columns: ColumnMeta[];
	/** The sorting key as the catalog prints it, e.g. `toDate(ts), id`. Empty when there is none. */
	sortingKey: string;
}

export interface SqlQuery {
	sql: string;
	/** Query parameters by name (sent as `param_<name>`). */
	params: Record<string, string>;
	settings?: Record<string, string>;
}

/** Collects parameters while a statement is built. */
class Params {
	readonly values: Record<string, string> = {};
	add(type: string, value: string): string {
		const name = `p${Object.keys(this.values).length}`;
		this.values[name] = escapeParam(value);
		return `{${name}:${type}}`;
	}
}

/** Query parameters are read in ClickHouse's `Escaped` text format. */
function escapeParam(value: string): string {
	return value.replaceAll('\\', '\\\\').replaceAll('\t', '\\t').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\u0000', '\\0');
}

const INTEGER = /^[+-]?\d+$/;
const DECIMAL = /^[+-]?(?:\d+(?:\.(\d*))?|\.(\d+))$/;
const INT256_MAX = 2n ** 255n - 1n;
const UINT256_MAX = 2n ** 256n - 1n;
/** ClickHouse's largest decimal precision. */
const MAX_DECIMAL_DIGITS = 76;

/**
 * A filter value as SQL. Integers and decimals are sent as the *widest* type, not the column's:
 * ClickHouse wraps an out-of-range integer parameter (`{p:UInt8}` = 300 reads as 44) and cuts a
 * decimal to the column's scale, and either would silently match the wrong rows.
 */
function valueSql(cell: Cell, column: ColumnMeta, params: Params): string {
	if (cell === null) throw new StudioError('bad_request', `The filter on ${column.name} needs a value.`);
	if (isTagged(cell) && cell.$t === 'truncated')
		throw new StudioError('bad_request', `The value for ${column.name} is a truncated preview.`);
	const value = cellToParam(cell);
	if (typeof value === 'object') throw new StudioError('bad_request', `${column.name} cannot be compared with that value.`);
	const text = String(value).trim();
	const bare = innerType(column.type);
	switch (column.kind) {
		case 'bigint':
		case 'number': {
			if (/^B?Float/.test(bare)) {
				if (text === '' || Number.isNaN(Number(text))) throw notA(column, 'a number', text);
				return params.add(/^Float32/.test(bare) ? 'Float32' : 'Float64', text);
			}
			if (DECIMAL.test(text) && !INTEGER.test(text)) return decimalSql(text, column, params);
			if (!INTEGER.test(text)) throw notA(column, 'a whole number', text);
			const integer = BigInt(text.replace(/^\+/, ''));
			if (integer > UINT256_MAX || integer < -INT256_MAX - 1n) throw notA(column, 'a number in range', text);
			return params.add(integer > INT256_MAX ? 'UInt256' : 'Int256', integer.toString());
		}
		case 'decimal':
			return decimalSql(text, column, params);
		case 'boolean':
			return params.add('Bool', text === '1' || text === 'true' ? 'true' : 'false');
		case 'date':
			return params.add('Date32', text);
		case 'datetime': {
			// Accepts both what the grid shows (`2026-01-01 00:00:00.5`, in the column's time zone)
			// and ISO 8601 with an offset.
			const zone = timeZoneOf(column.type);
			return `parseDateTime64BestEffort(${params.add('String', text)}, 9${zone ? `, ${stringLiteral(zone)}` : ''})`;
		}
		case 'uuid':
			return params.add('UUID', text);
		case 'text':
		case 'enum':
		case 'time':
			// Not trimmed: spaces are part of a text value.
			return params.add('String', String(value));
		default:
			throw new StudioError('unsupported', `${column.name} (${column.type}) can only be filtered by pattern or NULL. Use the SQL editor.`);
	}
}

function decimalSql(text: string, column: ColumnMeta, params: Params): string {
	const match = DECIMAL.exec(text);
	if (!match) throw notA(column, 'a decimal number', text);
	const scale = (match[1] ?? match[2] ?? '').length;
	if (text.replace(/\D/g, '').length > MAX_DECIMAL_DIGITS) throw notA(column, `a decimal of at most ${MAX_DECIMAL_DIGITS} digits`, text);
	return params.add(`Decimal(${MAX_DECIMAL_DIGITS}, ${scale})`, text);
}

function notA(column: ColumnMeta, what: string, text: string): StudioError {
	return new StudioError('bad_request', `${column.name} needs ${what}, not ${JSON.stringify(text)}.`);
}

export function findColumn(table: TableMeta, name: string): ColumnMeta {
	const column = table.columns.find((candidate) => candidate.name === name);
	if (!column) throw new StudioError('bad_request', `${table.name} has no column ${JSON.stringify(name)}.`);
	return column;
}

const COMPARISONS = { eq: '=', ne: '!=', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;

function filterSql(table: TableMeta, filter: { column: string; op: FilterOp; value?: Cell }, params: Params): string {
	const column = findColumn(table, filter.column);
	const name = quoteIdent(column.name);
	const value = filter.value ?? null;
	switch (filter.op) {
		case 'is-null':
			return `${name} IS NULL`;
		case 'not-null':
			return `${name} IS NOT NULL`;
		case 'eq':
			return value === null ? `${name} IS NULL` : `${name} = ${valueSql(value, column, params)}`;
		case 'ne': {
			if (value === null) return `${name} IS NOT NULL`;
			const differs = `${name} != ${valueSql(value, column, params)}`;
			// A NULL is different from the value too, as on the other engines.
			return column.nullable ? `(${differs} OR ${name} IS NULL)` : differs;
		}
		case 'lt':
		case 'lte':
		case 'gt':
		case 'gte':
			return `${name} ${COMPARISONS[filter.op]} ${valueSql(value, column, params)}`;
		case 'like':
		case 'ilike': {
			if (value === null) throw new StudioError('bad_request', `The ${filter.op} filter on ${column.name} needs a value.`);
			// LIKE only takes strings; anything else is matched by its text.
			const subject = column.kind === 'text' && /String/.test(column.type) ? name : `toString(${name})`;
			return `${subject} ${filter.op === 'like' ? 'LIKE' : 'ILIKE'} ${params.add('String', String(cellToParam(value)))}`;
		}
		case 'in': {
			if (!Array.isArray(value)) throw new StudioError('bad_request', `The in filter on ${column.name} needs a list.`);
			if (value.length === 0) return '0';
			return `${name} IN (${value.map((item) => valueSql(item, column, params)).join(', ')})`;
		}
	}
}

// ---------------------------------------------------------------- browse

export interface BrowsePlan extends SqlQuery {
	columns: ColumnMeta[];
	limit: number;
	offset: number;
}

export function encodeCursor(offset: number): string {
	return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}

export function decodeCursor(text: string): number {
	try {
		const offset = (JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as { o?: unknown }).o;
		if (Number.isSafeInteger(offset) && (offset as number) >= 0) return offset as number;
	} catch {
		// Fall through to the error below.
	}
	throw new StudioError('bad_request', 'The browse cursor is not valid.');
}

/**
 * One page of `table`, by offset: ClickHouse has no unique key to page on.
 *
 * - **MergeTree tables** are ordered by the requested sort, else by the sorting key (which the
 *   server reads in order, so an unsorted first page never scans the table). `_part, _part_offset`
 *   name one physical row, so they break ties. A merge between two pages can still move rows.
 * - **Anything else** (views, `Memory`, `Distributed`…) has no such columns, and sorting it would
 *   read all of it. One thread gives the same order each time without that.
 */
export function buildBrowse(table: TableMeta, query: BrowseQuery): BrowsePlan {
	if (!Number.isSafeInteger(query.limit) || query.limit < 1)
		throw new StudioError('bad_request', 'The page size must be a positive integer.');
	const params = new Params();
	// EPHEMERAL columns exist only while inserting and cannot be read.
	const columns = table.columns.filter((column) => column.defaultKind !== 'EPHEMERAL');
	const where = query.filter.map((filter) => filterSql(table, filter, params));
	const order = query.sort.map((sort) => `${quoteIdent(findColumn(table, sort.column).name)} ${sort.dir === 'desc' ? 'DESC' : 'ASC'}`);
	const merge = table.engine.endsWith('MergeTree');
	if (merge) {
		if (order.length === 0 && table.sortingKey) order.push(table.sortingKey);
		order.push('_part', '_part_offset');
	}
	const offset = query.cursor ? decodeCursor(query.cursor) : 0;
	return {
		sql:
			`SELECT ${columns.map((column) => quoteIdent(column.name)).join(', ')} FROM ${quoteIdent(table.name)}` +
			(where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '') +
			(order.length > 0 ? ` ORDER BY ${order.join(', ')}` : '') +
			// One more than the page, to know whether there is a next one.
			` LIMIT ${query.limit + 1} OFFSET ${offset}`,
		params: params.values,
		...(merge ? {} : { settings: { max_threads: '1' } }),
		columns,
		limit: query.limit,
		offset,
	};
}

// ---------------------------------------------------------------- errors

/** 1-based character offset into the run input of a syntax error (the server counts bytes). */
export function syntaxErrorPosition(statement: Statement, message: string): number | undefined {
	const at = /failed at position (\d+)/.exec(message)?.[1];
	if (!at) return undefined;
	const before = Buffer.from(statement.text, 'utf8').subarray(0, Math.max(0, Number(at) - 1));
	return statement.offset + before.toString('utf8').length + 1;
}
