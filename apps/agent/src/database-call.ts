import { SQL } from 'bun';
import {
	databaseEngineRegistry,
	sqlIdentifierPattern,
	type DatabaseCallEngine,
	type DatabaseCallResult,
	type WorkloadActivation,
} from '@yoal/contracts';

/**
 * `database.call` (D286, docs/CRON.md §3.2): one function or procedure call on a managed database,
 * run by its primary's agent as the owner over loopback.
 *
 * The control plane validated the name (`[schema.]name`, plain identifiers) and the arguments
 * (JSON scalars); this module quotes the name per engine and binds the arguments as parameters,
 * so nothing a schedule holds ever becomes SQL text. Argument values are never logged.
 */

/** The input as the agent receives it (defaults already applied by the control plane). */
export interface DatabaseCallTaskInput {
	engine: DatabaseCallEngine;
	function: string;
	args: Array<string | number | boolean | null>;
	mode: 'select' | 'call';
	role?: string;
	timeoutSeconds: number;
	resultBytes: number;
}

export interface CallStatement {
	text: string;
	params: unknown[];
}

/** One session: statements run in order; the rows of the last one are returned. */
export interface CallClient {
	run(statements: CallStatement[], options: { transaction: boolean }): Promise<unknown>;
	close(): Promise<void>;
}

export interface CallConnectOptions {
	adapter: 'postgres' | 'mysql';
	hostname: string;
	port: number;
	username: string;
	password: string;
	database: string;
}

export type CallConnector = (options: CallConnectOptions) => CallClient;

const CONNECT_TIMEOUT_SECONDS = 5;

/** Bun's built-in SQL client, one connection for the call. */
export function bunCallConnector(): CallConnector {
	return (options) => {
		const sql = new SQL({
			adapter: options.adapter,
			hostname: options.hostname,
			port: options.port,
			username: options.username,
			password: options.password,
			database: options.database,
			max: 1,
			connectionTimeout: CONNECT_TIMEOUT_SECONDS,
			idleTimeout: 5,
			maxLifetime: 0,
			tls: false,
			// MySQL 8's caching_sha2_password asks a plaintext client to fetch the server's RSA key on
			// the first login after a restart; Bun refuses unless allowed. The connection never leaves
			// node loopback, and the studio's mysql2 client does the same by default.
			...(options.adapter === 'mysql' ? { allowPublicKeyRetrieval: true } : {}),
		} as never);
		return {
			async run(statements, { transaction }) {
				const runAll = async (client: { unsafe: (text: string, params?: unknown[]) => Promise<unknown> }) => {
					let last: unknown = [];
					for (const statement of statements) last = await client.unsafe(statement.text, statement.params);
					return last;
				};
				if (transaction) return sql.begin((tx) => runAll(tx as never));
				return runAll(sql as never);
			},
			async close() {
				await sql.close({ timeout: 0 });
			},
		};
	};
}

/** Quote a validated `[schema.]name` for the engine. Throws on anything the contract would refuse. */
export function quoteFunctionName(engine: DatabaseCallEngine, name: string): string {
	const parts = name.split('.');
	if (parts.length > 2 || parts.some((part) => !sqlIdentifierPattern.test(part))) throw new Error('The function name is not a plain [schema.]name.');
	return parts.map((part) => quoteIdentifier(engine, part)).join('.');
}

function quoteIdentifier(engine: DatabaseCallEngine, identifier: string): string {
	if (!sqlIdentifierPattern.test(identifier)) throw new Error('Not a plain identifier.');
	return engine === 'postgres' ? `"${identifier}"` : `\`${identifier}\``;
}

/** The statements for one call, in order. The last one is the call itself. */
export function buildCallStatements(input: DatabaseCallTaskInput): { statements: CallStatement[]; transaction: boolean } {
	const name = quoteFunctionName(input.engine, input.function);
	const timeoutMs = Math.max(1, Math.round(input.timeoutSeconds * 1000));
	if (input.engine === 'postgres') {
		const placeholders = input.args.map((_, index) => `$${index + 1}`).join(', ');
		const statements: CallStatement[] = [{ text: `SET LOCAL statement_timeout = ${timeoutMs}`, params: [] }];
		if (input.role) statements.push({ text: `SET LOCAL ROLE ${quoteIdentifier('postgres', input.role)}`, params: [] });
		statements.push({
			text: input.mode === 'call' ? `CALL ${name}(${placeholders})` : `SELECT ${name}(${placeholders}) AS result`,
			params: [...input.args],
		});
		return { statements, transaction: true };
	}
	if (input.role) throw new Error('Running as another role is PostgreSQL only.');
	const placeholders = input.args.map(() => '?').join(', ');
	const statements: CallStatement[] = [];
	if (input.engine === 'mariadb') {
		// MariaDB's limit covers every statement, CALL included (seconds, fractional allowed).
		statements.push({ text: `SET SESSION max_statement_time = ${Math.max(0.001, input.timeoutSeconds)}`, params: [] });
	} else if (input.mode === 'select') {
		// MySQL's limit applies to read-only SELECTs only; the client timeout covers CALL.
		statements.push({ text: `SET SESSION max_execution_time = ${timeoutMs}`, params: [] });
	}
	statements.push({
		text: input.mode === 'call' ? `CALL ${name}(${placeholders})` : `SELECT ${name}(${placeholders}) AS result`,
		params: [...input.args],
	});
	return { statements, transaction: false };
}

/** The owner's credentials, from the engine's container env names, else the monitor block. */
export function ownerCredentials(engine: DatabaseCallEngine, activation: WorkloadActivation): { username: string; password: string; database: string } {
	const names = databaseEngineRegistry[engine].containerEnv;
	const env = activation.env ?? {};
	const username = (names && env[names.user]) || activation.monitor?.ownerUser;
	const password = (names && env[names.password]) || activation.monitor?.ownerPassword;
	const database = (names && names.database && env[names.database]) || activation.monitor?.databaseName;
	if (!username || !password || !database) throw new Error('The database activation has no owner credentials.');
	return { username, password, database };
}

/** JSON-safe copy: bigint → string, bytes → base64, Date → ISO; nested values recursed. */
export function jsonSafe(value: unknown, depth = 0): unknown {
	if (value === null || value === undefined) return null;
	if (typeof value === 'bigint') return value.toString();
	if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
	if (typeof value === 'string' || typeof value === 'boolean') return value;
	if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
	if (value instanceof Uint8Array || value instanceof ArrayBuffer) return Buffer.from(value as Uint8Array).toString('base64');
	if (depth > 8) return String(value);
	if (Array.isArray(value)) return value.map((item) => jsonSafe(item, depth + 1));
	if (typeof value === 'object') {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = jsonSafe(item, depth + 1);
		return out;
	}
	return null;
}

/** Rows from whatever the driver returned (a MySQL CALL can return nested result sets). */
export function rowsOf(result: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(result)) return [];
	const rows = [...result];
	if (rows.length > 0 && Array.isArray(rows[0])) return (rows[0] as unknown[]).filter(isRecord);
	return rows.filter(isRecord);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The first row, JSON-safe, kept to `limit` bytes of JSON. Whole columns are kept while they fit;
 * a string column that does not fit is cut. `limit` 0 keeps nothing.
 */
export function capRow(row: Record<string, unknown> | undefined, limit: number): { row: Record<string, unknown> | null; truncated: boolean } {
	if (!row || limit <= 0) return { row: null, truncated: false };
	const safe = jsonSafe(row) as Record<string, unknown>;
	if (JSON.stringify(safe).length <= limit) return { row: safe, truncated: false };
	const out: Record<string, unknown> = {};
	let used = 2;
	for (const [key, value] of Object.entries(safe)) {
		const size = JSON.stringify(key).length + 1 + JSON.stringify(value).length + 1;
		if (used + size <= limit) {
			out[key] = value;
			used += size;
			continue;
		}
		const room = limit - used - JSON.stringify(key).length - 4;
		if (typeof value === 'string' && room > 0) out[key] = value.slice(0, room);
		break;
	}
	return { row: out, truncated: true };
}

export interface DatabaseCallOptions {
	/** Loopback host port the helper published for the database. */
	port: number;
	activation: WorkloadActivation;
	connect?: CallConnector;
	signal?: AbortSignal;
}

/** Run one call with a client-side timeout that closes the connection. */
export async function runDatabaseCall(input: DatabaseCallTaskInput, options: DatabaseCallOptions): Promise<DatabaseCallResult> {
	const { statements, transaction } = buildCallStatements(input);
	const credentials = ownerCredentials(input.engine, options.activation);
	const client = (options.connect ?? bunCallConnector())({
		adapter: input.engine === 'postgres' ? 'postgres' : 'mysql',
		hostname: '127.0.0.1',
		port: options.port,
		...credentials,
	});
	const started = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const stop = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`The call timed out after ${input.timeoutSeconds} s.`)), input.timeoutSeconds * 1000);
		if (options.signal) {
			onAbort = () => reject(new Error('The call was stopped because the agent is shutting down.'));
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener('abort', onAbort, { once: true });
		}
	});
	try {
		const result = await Promise.race([client.run(statements, { transaction }), stop]);
		const rows = rowsOf(result);
		const { row, truncated } = capRow(rows[0], input.resultBytes);
		return { rowCount: rows.length, row, truncated, durationMs: Math.round((performance.now() - started) * 10) / 10 };
	} finally {
		clearTimeout(timer);
		if (onAbort) options.signal?.removeEventListener('abort', onAbort);
		await client.close().catch(() => undefined);
	}
}
