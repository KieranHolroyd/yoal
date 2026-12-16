/**
 * Migration ↔ schema parity (D492). The SQL files in `migrations/` are what every install runs;
 * `schema.ts` is what Drizzle queries. They are written by hand side by side, so this module
 * applies every migration to a fresh in-memory SQLite database and compares the result with the
 * Drizzle tables.
 *
 * Errors (the check fails): a table or column declared in `schema.ts` that the migrations never
 * create, or one whose declared type, NOT NULL or primary-key flag differs. Those break queries
 * at runtime on a real install.
 *
 * Warnings (reported, never fatal): columns the migrations create on a `schema.ts` table that
 * `schema.ts` does not declare. Raw-SQL code may own them. Tables that `schema.ts` does not
 * declare at all (Better Auth, raw-SQL stores, `yoal_migrations`) are out of scope.
 */
import { Database } from 'bun:sqlite';
import { is } from 'drizzle-orm';
import { SQLiteTable, getTableConfig } from 'drizzle-orm/sqlite-core';
import { migrate } from './index.ts';
import * as schema from './schema.ts';

export interface ParityReport {
	tables: number;
	errors: string[];
	warnings: string[];
}

/**
 * Differences that predate this check and are harmless, keyed `table.column`. Each entry says
 * why it is safe. Add to this list only with that reason; fix the drift instead where you can.
 */
export const KNOWN_DRIFT: Readonly<Record<string, string>> = {
	// 0125 declared REAL; schema.ts reads it as integer(). SQLite keeps the stored value either
	// way and Drizzle's number mode returns it unchanged, so a fractional lag still round-trips.
	'control_state.replication_lag_seconds': 'type REAL in 0125_control_epoch.sql, integer() in schema.ts',
};

interface ColumnInfo {
	name: string;
	type: string;
	notnull: number;
	pk: number;
}

/** SQLite's declared type with any `(n)` size dropped, upper-cased. */
function baseType(type: string): string {
	return type.replace(/\(.*$/, '').trim().toUpperCase();
}

export function schemaTables(): SQLiteTable[] {
	return (Object.values(schema) as unknown[]).filter((value): value is SQLiteTable => is(value, SQLiteTable));
}

/** Compare `schema.ts` with a database that has every migration applied. */
export function compareSchema(sqlite: Database): ParityReport {
	const errors: string[] = [];
	const warnings: string[] = [];
	const tables = schemaTables();
	for (const table of tables) {
		const config = getTableConfig(table);
		const columns = sqlite.query<ColumnInfo, []>(`PRAGMA table_xinfo("${config.name}")`).all();
		if (columns.length === 0) {
			errors.push(`table ${config.name} is in schema.ts but no migration creates it`);
			continue;
		}
		const actual = new Map(columns.map((column) => [column.name, column]));
		const compositeKey = new Set(config.primaryKeys.flatMap((key) => key.columns.map((column) => column.name)));
		for (const column of config.columns) {
			const key = `${config.name}.${column.name}`;
			const found = actual.get(column.name);
			if (!found) {
				errors.push(`column ${key} is in schema.ts but no migration creates it`);
				continue;
			}
			if (KNOWN_DRIFT[key]) continue;
			const declared = baseType(column.getSQLType());
			if (baseType(found.type) !== declared)
				errors.push(`column ${key}: schema.ts says ${declared}, migrations say ${found.type || '(none)'}`);
			const primary = column.primary || compositeKey.has(column.name);
			if (primary !== found.pk > 0)
				errors.push(`column ${key}: schema.ts primary key ${primary}, migrations ${found.pk > 0}`);
			// SQLite lets a non-integer primary key hold NULL unless NOT NULL is spelled out, so the
			// flag is compared only for ordinary columns.
			if (!primary && column.notNull !== (found.notnull === 1))
				errors.push(`column ${key}: schema.ts NOT NULL ${column.notNull}, migrations ${found.notnull === 1}`);
		}
		const declaredNames = new Set(config.columns.map((column) => column.name));
		for (const column of columns)
			if (!declaredNames.has(column.name))
				warnings.push(`column ${config.name}.${column.name} exists in migrations but not in schema.ts`);
	}
	return { tables: tables.length, errors, warnings };
}

/** Apply every migration to a fresh in-memory database and compare it with `schema.ts`. */
export function checkSchemaParity(): ParityReport {
	const sqlite = new Database(':memory:', { create: true, strict: true });
	try {
		sqlite.run('PRAGMA foreign_keys = ON');
		migrate(sqlite);
		return compareSchema(sqlite);
	} finally {
		sqlite.close();
	}
}
