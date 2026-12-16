import { describe, expect, test } from 'bun:test';
import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { D1DatabaseObject } from './d1.js';

const BASE = 'https://d1.internal';

/**
 * `bun:sqlite` adapter for workerd's `DurableObjectStorage.sql`.
 *
 * The real cursor exposes `columnNames`, `raw()` and `rowsRead`/`rowsWritten`; Bun gives us the
 * column names and rows, so `rowsRead` is the number of rows the statement returned (a SELECT's
 * result size, not the rows SQLite scanned) and `rowsWritten` is the `total_changes()` delta around
 * the statement. Both are close enough to exercise the worker's metadata arithmetic.
 */
class FakeSqlCursor {
	columnNames: string[];
	rowsRead: number;
	rowsWritten: number;
	#rows: unknown[][];

	constructor(columnNames: string[], rows: unknown[][], rowsWritten: number) {
		this.columnNames = columnNames;
		this.#rows = rows;
		this.rowsRead = rows.length;
		this.rowsWritten = rowsWritten;
	}

	raw() {
		return this.#rows[Symbol.iterator]();
	}

	toArray() {
		return this.#rows.map((row) =>
			Object.fromEntries(this.columnNames.map((name, index) => [name, row[index]])),
		);
	}
}

function toBunValue(value: unknown) {
	if (value instanceof ArrayBuffer) return new Uint8Array(value);
	if (ArrayBuffer.isView(value)) return value;
	return value;
}

class FakeSqlStorage {
	db: Database;

	constructor(db: Database) {
		this.db = db;
	}

	/** Page-based size, so it grows when a statement allocates pages like a real SQLite file. */
	get databaseSize() {
		const pageCount = (this.db.query('PRAGMA page_count').get() as { page_count: number }).page_count;
		const pageSize = (this.db.query('PRAGMA page_size').get() as { page_size: number }).page_size;
		return pageCount * pageSize;
	}

	exec(sql: string, ...params: unknown[]) {
		const before = this.totalChanges();
		const statement = this.db.query(sql);
		const rows = (statement.values(...(params.map(toBunValue) as SQLQueryBindings[])) as unknown[][] | null) ?? [];
		const after = this.totalChanges();
		return new FakeSqlCursor([...statement.columnNames], rows, after - before);
	}

	totalChanges() {
		return (this.db.query('SELECT total_changes() AS n').get() as { n: number }).n;
	}
}

function makeObject() {
	const db = new Database(':memory:');
	const sql = new FakeSqlStorage(db);
	const storage = {
		sql,
		// The worker runs every request in one transaction; BEGIN/ROLLBACK gives the test the same
		// all-or-nothing behaviour workerd's `storage.transaction` gives the real object.
		async transaction(fn: () => unknown) {
			db.run('BEGIN');
			try {
				const result = await fn();
				db.run('COMMIT');
				return result;
			} catch (error) {
				try {
					db.run('ROLLBACK');
				} catch {
					// SQLite may already have rolled the transaction back for a fatal error.
				}
				throw error;
			}
		},
	};
	return { object: new D1DatabaseObject({ storage }, {}), db, sql };
}

function request(path: string, body: unknown, params: Record<string, string> = {}) {
	const search = new URLSearchParams(params);
	const suffix = search.toString();
	return new Request(`${BASE}${path}${suffix ? `?${suffix}` : ''}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: typeof body === 'string' ? body : JSON.stringify(body),
	});
}

/** The raw reply: an array of success responses, or one failure object. */
async function query(
	object: InstanceType<typeof D1DatabaseObject>,
	body: unknown,
	format?: string,
): Promise<any> {
	const response = await object.fetch(
		request('/query', body, format === undefined ? {} : { resultsFormat: format }),
	);
	expect(response.status).toBe(200);
	return response.json();
}

/** The reply for exactly one statement, unwrapped from the one-element array. */
async function queryOne(
	object: InstanceType<typeof D1DatabaseObject>,
	body: unknown,
	format?: string,
): Promise<any> {
	const reply = await query(object, body, format);
	expect(Array.isArray(reply)).toBe(true);
	expect(reply).toHaveLength(1);
	return reply[0];
}

describe('D1DatabaseObject /query', () => {
	test('creates a table, inserts a row and selects it back as objects', async () => {
		const { object } = makeObject();
		const created = await queryOne(object, {
			sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT)',
		});
		expect(created.success).toBe(true);
		expect(created.results).toEqual([]);

		const inserted = await queryOne(object, {
			sql: 'INSERT INTO users (name) VALUES (?)',
			params: ['ada'],
		});
		expect(inserted.success).toBe(true);
		expect(inserted.meta.changes).toBe(1);
		expect(inserted.meta.last_row_id).toBe(1);
		expect(inserted.meta.changed_db).toBe(true);
		expect(inserted.meta.rows_written).toBe(1);

		const selected = await queryOne(object, { sql: 'SELECT id, name FROM users' });
		expect(selected.success).toBe(true);
		expect(selected.results).toEqual([{ id: 1, name: 'ada' }]);
		expect(selected.meta.changed_db).toBe(false);
		expect(selected.meta.rows_read).toBe(1);
		expect(selected.meta.rows_written).toBe(0);
	});

	test('rolls the whole request back when a later statement fails', async () => {
		const { object } = makeObject();
		await queryOne(object, { sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY)' });

		const failed = await query(object, [
			{ sql: 'INSERT INTO t (id) VALUES (1)' },
			{ sql: 'SELEC broken' },
		]);
		expect(failed.success).toBe(false);
		expect(failed.error).toContain('syntax error');
		// A failed batch answers one failure object, not an array: d1-api throws D1_ERROR on it.
		expect(Array.isArray(failed)).toBe(false);

		const after = await queryOne(object, { sql: 'SELECT COUNT(*) AS n FROM t' });
		expect(after.results).toEqual([{ n: 0 }]);
	});
});
