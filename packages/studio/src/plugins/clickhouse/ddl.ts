/**
 * Structure edits (`alter`) for ClickHouse, rendered as DDL. Pure: the session reads the object's
 * engine and current column from the catalog and passes them in.
 *
 * DDL takes no query parameters, so this is the one place the plugin writes values into SQL text.
 * Names are backtick-quoted, types and default expressions are re-checked against the protocol's
 * patterns, and string literals are escaped.
 */
import {
	DEFAULT_EXPRESSION_PATTERN,
	isColumnType,
	StudioError,
	type ColumnDefault,
	type ColumnSpec,
	type ObjectRef,
	type SchemaChange,
	type SchemaChangeOp,
} from '../../protocol.ts';
import { quoteIdent, stringLiteral, type ColumnMeta } from './sql.ts';
import { isNullable, parseType, withoutNullable } from './types.ts';

/**
 * What the plugin accepts. No index edits: a ClickHouse index is a data-skipping index whose
 * type (`minmax`, `bloom_filter`, `set`…) is the whole decision, and the form has no field for it.
 */
export const CLICKHOUSE_STRUCTURE: SchemaChangeOp[] = [
	'create-table',
	'rename',
	'drop',
	'truncate',
	'add-column',
	'drop-column',
	'rename-column',
	'alter-column',
];

function bad(message: string): StudioError {
	return new StudioError('bad_request', message);
}

/** Types `Nullable()` cannot hold; their empty value stands for "nothing". */
const NEVER_NULL = /^(?:Array|Map|Tuple|Nested|Variant|Dynamic|JSON|Object|AggregateFunction|SimpleAggregateFunction)$/;

/** `type` as asked for, with or without NULL. */
export function typeSql(type: string, nullable: boolean): string {
	const trimmed = type.trim();
	if (!isColumnType(trimmed)) throw bad(`"${type}" is not a column type the studio accepts.`);
	if (!nullable) return withoutNullable(trimmed);
	if (isNullable(trimmed)) return trimmed;
	const { name, args } = parseType(trimmed);
	if (NEVER_NULL.test(name)) throw bad(`A ${name} column cannot allow NULL in ClickHouse. Untick "Allows NULL".`);
	if (name === 'LowCardinality' && args[0]) return `LowCardinality(Nullable(${args[0]}))`;
	return `Nullable(${trimmed})`;
}

export function defaultSql(value: ColumnDefault): string {
	if ('expression' in value) {
		const expression = value.expression.trim();
		if (!DEFAULT_EXPRESSION_PATTERN.test(expression))
			throw bad(`"${value.expression}" is not a default expression the studio accepts.`);
		return expression;
	}
	const { literal } = value;
	if (typeof literal === 'string') return stringLiteral(literal);
	if (typeof literal === 'number' && !Number.isFinite(literal)) throw bad('A numeric default must be finite.');
	return String(literal);
}

function columnDefinition(spec: ColumnSpec): string {
	if (spec.identity) throw bad('ClickHouse has no auto-incrementing columns. Use a UUID with the default generateUUIDv4().');
	const type = typeSql(spec.type, spec.nullable);
	return `${quoteIdent(spec.name)} ${type}${spec.default === undefined ? '' : ` DEFAULT ${defaultSql(spec.default)}`}`;
}

function objectName(object: ObjectRef, kinds: readonly string[], what: string): string {
	const [name] = object.path;
	if (object.path.length !== 1 || name === undefined || !kinds.includes(object.kind))
		throw bad(`${what} needs a ${kinds.join(' or ')} at the top of the tree, not ${object.kind} ${object.path.join('.')}.`);
	return name;
}

function createTable(change: Extract<SchemaChange, { op: 'create-table' }>): string {
	if (change.parent.length > 0) throw bad('Tables are created at the top of the tree: the session is scoped to one database.');
	const columns = new Map<string, ColumnSpec>();
	for (const column of change.columns) {
		if (columns.has(column.name)) throw bad(`Column ${column.name} is listed twice.`);
		columns.set(column.name, column);
	}
	if (new Set(change.primaryKey).size !== change.primaryKey.length) throw bad('A key column is listed twice.');
	for (const key of change.primaryKey) {
		const column = columns.get(key);
		if (!column) throw bad(`Key column ${key} is not one of the table's columns.`);
		if (column.nullable) throw bad(`Key column ${key} cannot allow NULL.`);
	}
	const order = change.primaryKey.length > 0 ? `(${change.primaryKey.map(quoteIdent).join(', ')})` : 'tuple()';
	return `CREATE TABLE ${quoteIdent(change.name)} (\n  ${change.columns.map(columnDefinition).join(',\n  ')}\n)\nENGINE = MergeTree\nORDER BY ${order}`;
}

function alterColumn(change: Extract<SchemaChange, { op: 'alter-column' }>, current: ColumnMeta): string[] {
	const table = quoteIdent(objectName(change.object, ['table'], 'Changing a column'));
	const column = quoteIdent(change.column);
	if (current.defaultKind !== '' && current.defaultKind !== 'DEFAULT')
		throw bad(`${change.column} is ${current.defaultKind === 'ALIAS' ? 'an' : 'a'} ${current.defaultKind} column; change it in the SQL editor.`);
	const type = typeSql(change.type ?? current.type, change.nullable ?? isNullable(current.type));
	const statements: string[] = [];
	const definition: string[] = [];
	if (type !== current.type) definition.push(type);
	if (change.default !== undefined && change.default !== null) definition.push(`DEFAULT ${defaultSql(change.default)}`);
	// Dropped first, so the new type never has to accept the old default.
	if (change.default === null && current.defaultKind === 'DEFAULT') statements.push(`ALTER TABLE ${table} MODIFY COLUMN ${column} REMOVE DEFAULT`);
	if (definition.length > 0) statements.push(`ALTER TABLE ${table} MODIFY COLUMN ${column} ${definition.join(' ')}`);
	if (statements.length === 0) throw bad('The change does not alter anything.');
	return statements;
}

/** What the session looks up before rendering. */
export interface CurrentObject {
	/** The object's table engine (`Dictionary` needs its own statements). */
	engine?: string;
	/** The column an `alter-column` acts on. */
	column?: ColumnMeta;
}

export function renderAlter(change: SchemaChange, current: CurrentObject = {}): string[] {
	switch (change.op) {
		case 'create-table':
			return [createTable(change)];
		case 'rename': {
			const from = objectName(change.object, ['table', 'view', 'materialized-view'], 'Renaming');
			const what = current.engine === 'Dictionary' ? 'DICTIONARY' : 'TABLE';
			return [`RENAME ${what} ${quoteIdent(from)} TO ${quoteIdent(change.name)}`];
		}
		case 'drop': {
			const name = objectName(change.object, ['table', 'view', 'materialized-view'], 'Dropping');
			const what = current.engine === 'Dictionary' ? 'DICTIONARY' : change.object.kind === 'table' ? 'TABLE' : 'VIEW';
			return [`DROP ${what} ${quoteIdent(name)}`];
		}
		case 'truncate':
			return [`TRUNCATE TABLE ${quoteIdent(objectName(change.object, ['table'], 'Emptying'))}`];
		case 'add-column':
			return [`ALTER TABLE ${quoteIdent(objectName(change.object, ['table'], 'Adding a column'))} ADD COLUMN ${columnDefinition(change.column)}`];
		case 'drop-column':
			return [`ALTER TABLE ${quoteIdent(objectName(change.object, ['table'], 'Dropping a column'))} DROP COLUMN ${quoteIdent(change.column)}`];
		case 'rename-column':
			return [
				`ALTER TABLE ${quoteIdent(objectName(change.object, ['table'], 'Renaming a column'))} RENAME COLUMN ${quoteIdent(change.column)} TO ${quoteIdent(change.name)}`,
			];
		case 'alter-column':
			if (!current.column) throw new StudioError('not_found', `No column ${change.column}.`);
			return alterColumn(change, current.column);
		case 'create-index':
		case 'drop-index':
		case 'create-schema':
		case 'create-collection':
			throw new StudioError('unsupported', `ClickHouse sessions cannot ${change.op}. Use the SQL editor.`);
	}
}
