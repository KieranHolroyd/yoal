/**
 * ClickHouse type names → grid kinds, and values from `JSONCompactEachRow` → cells. ClickHouse
 * types nest (`Array(Tuple(x UInt8, y Nullable(String)))`), so this parses the type name and walks
 * the value with it. Pure, so all of it is unit-tested.
 *
 * The session asks the server to quote 64-bit integers, decimals and NaN/Inf, so nothing is
 * rounded by `JSON.parse` before it gets here.
 */
import { bigintCell, bytesCell, CELL_PREVIEW_BYTES, dateCell, datetimeCell, decimalCell, jsonCell, textCell } from '../../cells.ts';
import type { Cell, CellKind } from '../../protocol.ts';

// ---------------------------------------------------------------- type names

export interface ChType {
	name: string;
	/** Top-level arguments as written: `Map(String, UInt64)` → `['String', 'UInt64']`. */
	args: string[];
}

const parsed = new Map<string, ChType>();
const CACHE_LIMIT = 2_000;

export function parseType(type: string): ChType {
	const text = type.trim();
	const cached = parsed.get(text);
	if (cached) return cached;
	const open = text.indexOf('(');
	const result: ChType =
		open < 0 || !text.endsWith(')') ? { name: text, args: [] } : { name: text.slice(0, open).trim(), args: splitTopLevel(text.slice(open + 1, -1)) };
	if (parsed.size >= CACHE_LIMIT) parsed.clear();
	parsed.set(text, result);
	return result;
}

/** Split on commas outside parentheses, strings and quoted identifiers. */
export function splitTopLevel(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < text.length; i += 1) {
		const char = text[i];
		if (char === "'" || char === '`' || char === '"') {
			i += 1;
			while (i < text.length && text[i] !== char) i += text[i] === '\\' ? 2 : 1;
		} else if (char === '(' || char === '[') depth += 1;
		else if (char === ')' || char === ']') depth -= 1;
		else if (char === ',' && depth === 0) {
			parts.push(text.slice(start, i).trim());
			start = i + 1;
		}
	}
	const last = text.slice(start).trim();
	if (last !== '') parts.push(last);
	return parts;
}

/** `LowCardinality`, `Nullable` and `SimpleAggregateFunction` store the plain inner value. */
export function innerType(type: string): string {
	let current = type.trim();
	while (true) {
		const { name, args } = parseType(current);
		const inner = name === 'Nullable' || name === 'LowCardinality' ? args[0] : name === 'SimpleAggregateFunction' ? args.at(-1) : undefined;
		if (inner === undefined) return current;
		current = inner;
	}
}

export function isNullable(type: string): boolean {
	const { name, args } = parseType(type);
	if (name === 'Nullable') return true;
	return name === 'LowCardinality' && args[0] !== undefined && isNullable(args[0]);
}

/** The type without its `Nullable` wrapper; the studio shows nullability on its own. */
export function withoutNullable(type: string): string {
	const { name, args } = parseType(type);
	if (name === 'Nullable' && args[0] !== undefined) return args[0];
	if (name === 'LowCardinality' && args[0] !== undefined) return `LowCardinality(${withoutNullable(args[0])})`;
	return type.trim();
}

const INTEGER = /^U?Int(8|16|32|64|128|256)$/;
const FLOAT = /^(?:B?Float\d+)$/;
const DECIMAL = /^Decimal(?:32|64|128|256)?$/;
const GEO = /^(?:Point|Ring|LineString|MultiLineString|Polygon|MultiPolygon|Geometry)$/;
const STRUCTURED = /^(?:Map|Tuple|Nested|JSON|Object|Variant|Dynamic)$/;

export function kindOf(type: string): CellKind {
	const { name } = parseType(innerType(type));
	const integer = INTEGER.exec(name);
	if (integer) return Number(integer[1]) > 32 ? 'bigint' : 'number';
	if (FLOAT.test(name)) return 'number';
	if (DECIMAL.test(name)) return 'decimal';
	if (STRUCTURED.test(name) || GEO.test(name)) return 'json';
	switch (name) {
		case 'Bool':
			return 'boolean';
		case 'String':
		case 'FixedString':
		case 'IPv4':
		case 'IPv6':
			return 'text';
		case 'Date':
		case 'Date32':
			return 'date';
		case 'DateTime':
		case 'DateTime32':
		case 'DateTime64':
			return 'datetime';
		case 'Time':
		case 'Time64':
			return 'time';
		case 'UUID':
			return 'uuid';
		case 'Enum':
		case 'Enum8':
		case 'Enum16':
			return 'enum';
		case 'Array':
		case 'QBit':
			return 'array';
		case 'AggregateFunction':
			return 'bytes';
		default:
			return name.startsWith('Interval') ? 'interval' : 'unknown';
	}
}

/** The time zone in `DateTime('Europe/London')` / `DateTime64(3, 'UTC')`, or null for the server's. */
export function timeZoneOf(type: string): string | null {
	for (const arg of parseType(innerType(type)).args) {
		const match = /^'([A-Za-z0-9_+\-/]+)'$/.exec(arg);
		if (match) return match[1] as string;
	}
	return null;
}

// ---------------------------------------------------------------- values

/**
 * One result line. A `String` may hold any bytes and the server writes them raw, so a line that is
 * not UTF-8 is read byte by byte, and only its non-text strings become `Uint8Array`.
 */
export function parseLine(line: Uint8Array): unknown {
	let text: string;
	try {
		text = strict.decode(line);
	} catch {
		return JSON.parse(Buffer.from(line).toString('latin1'), (_key, value: unknown) =>
			typeof value === 'string' ? fromLatin1(value) : value,
		);
	}
	return JSON.parse(text);
}

const strict = new TextDecoder('utf-8', { fatal: true });

function fromLatin1(value: string): string | Uint8Array {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: every ASCII character is meant
	if (/^[\u0000-\u007f]*$/.test(value)) return value;
	const pieces: Buffer[] = [];
	// Characters above 0xff only come from `\uXXXX` escapes; everything else is one raw byte.
	for (const char of value) pieces.push(char.charCodeAt(0) > 0xff ? Buffer.from(char, 'utf8') : Buffer.from(char, 'latin1'));
	const bytes = Buffer.concat(pieces);
	try {
		return strict.decode(bytes);
	} catch {
		return new Uint8Array(bytes);
	}
}

export function encodeCell(type: string, value: unknown): Cell {
	if (value === null || value === undefined) return null;
	if (value instanceof Uint8Array) return bytesCell(value);
	const base = innerType(type);
	switch (kindOf(base)) {
		case 'number':
			// Quoted: 'nan', 'inf', '-inf'.
			return typeof value === 'number' ? value : decimalCell(String(value));
		case 'bigint':
			return bigintCell(value as string | number);
		case 'decimal':
			return decimalCell(value as string | number);
		case 'boolean':
			return Boolean(value);
		case 'date':
			return dateCell(String(value));
		case 'datetime':
			return datetimeCell(String(value));
		case 'array': {
			if (!Array.isArray(value)) return jsonCell(plain(base, value));
			const element = parseType(base).args[0] ?? 'String';
			// One cell never carries more than the preview size, however long the array is.
			if (JSON.stringify(value).length > CELL_PREVIEW_BYTES) return jsonCell(plain(base, value));
			return value.map((item) => encodeCell(element, item));
		}
		case 'json':
			return jsonCell(plain(base, value));
		case 'bytes':
			// Aggregation states are binary even when they happen to be valid text.
			return bytesCell(Buffer.from(String(value), 'utf8'));
		case 'interval':
			return typeof value === 'number' ? value : String(value);
		default:
			return typeof value === 'string' ? textCell(value) : typeof value === 'object' ? jsonCell(value) : (value as Cell);
	}
}

const NAMED = /^(?:`((?:[^`\\]|\\.)*)`|([A-Za-z_][A-Za-z0-9_.]*))\s+(\S[\s\S]*)$/;

/** A value inside a JSON cell: quoted integers become numbers again where that is exact. */
function plain(type: string, value: unknown): unknown {
	if (value === null || value === undefined) return null;
	if (value instanceof Uint8Array) return Buffer.from(value).toString('utf8');
	const base = innerType(type);
	const { name, args } = parseType(base);
	if (INTEGER.test(name) && typeof value === 'string') {
		const number = Number(value);
		return Number.isSafeInteger(number) ? number : value;
	}
	if (name === 'Array' && Array.isArray(value)) return value.map((item) => plain(args[0] ?? 'String', item));
	if (typeof value !== 'object') return value;
	if (name === 'Map') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(args[1] ?? 'String', item)]));
	if (name === 'Tuple' || name === 'Nested') {
		const fields = args.map((arg) => {
			const named = NAMED.exec(arg);
			return named ? { name: named[1] ?? named[2], type: named[3] as string } : { name: undefined, type: arg };
		});
		if (Array.isArray(value)) return value.map((item, i) => plain(fields[i]?.type ?? 'String', item));
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, plain(fields.find((field) => field.name === key)?.type ?? 'String', item)]),
		);
	}
	return value;
}
