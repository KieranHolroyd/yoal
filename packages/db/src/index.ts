import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { existsSync, mkdirSync, openSync, readSync, closeSync } from 'node:fs';
import { dirname } from 'node:path';
import * as schema from './schema.ts';
import { migrations } from './migrations.ts';

export * from './schema.ts';
export { migrations } from './migrations.ts';

export type YoalDb = ReturnType<typeof createDb>['db'];

export interface OpenOptions {
	/** SQLite file path, or `:memory:` for tests. */
	path: string;
	/** Run pending SQL migrations on open. Default true. */
	migrate?: boolean;
	/**
	 * Open read-only without changing journal_mode or running migrations (CONTROL-STANDBY-BUILD P2).
	 * Required on a control-plane standby following Litestream `restore -f` so the standby never
	 * overwrites frames being applied by `yoal-control-follow.service`.
	 */
	readonly?: boolean;
}

/**
 * Migration ids that were published under an earlier name. An install that already applied the
 * old id has the schema change, so the renamed migration is recorded as applied instead of rerun
 * (SQLite's `ALTER TABLE` is not idempotent). Forward-only: aliases never remove history.
 */
export const migrationAliases: Readonly<Record<string, readonly string[]>> = {
	// v2 shipped this as 0003 before the v2 backend migration took that number.
	'0004_deployment_promoted_at.sql': ['0003_deployment_promoted_at.sql'],
	// D126's variant migration first landed as 0053, before 0053_backup_locations took that
	// number; it then sat at 0067 until the unreleased 0052–0066 range was packed gap-free.
	// Every file below runs non-idempotent ALTERs, so an install (in practice a dev database)
	// that applied an old id must not run the new one.
	'0055_database_variant.sql': ['0053_database_variant.sql', '0067_database_variant.sql'],
	'0056_workload_restart.sql': ['0054_workload_restart.sql', '0068_workload_restart.sql'],
	'0057_storage_replication_runner.sql': ['0059_storage_replication_runner.sql'],
	'0058_failover_events.sql': ['0060_failover_events.sql'],
	'0059_jobs.sql': ['0061_jobs.sql'],
	'0060_log_drains.sql': ['0063_log_drains.sql'],
	'0061_app_volume_snapshots.sql': ['0064_app_volume_snapshots.sql'],
	'0062_oauth_client_usage.sql': ['0065_oauth_client_usage.sql'],
	'0063_email_sandbox_flows.sql': ['0066_email_sandbox_flows.sql'],
	'0064_database_replica_streaming.sql': ['0069_database_replica_streaming.sql'],
	'0065_database_pitr_window.sql': ['0070_database_pitr_window.sql'],
	'0066_blueprints.sql': ['0071_blueprints.sql'],
};

/**
 * Cached serialized SQLite image of a freshly migrated `:memory:` database.
 * Running all 149+ forward-only migrations from scratch takes ~280 ms; deserializing the
 * pre-migrated image takes ~0.2 ms (~1,400x faster) while giving each caller an isolated
 * in-memory copy.
 */
let migratedMemorySnapshot: Uint8Array | null = null;

function getMigratedMemorySnapshot(): Uint8Array {
	if (migratedMemorySnapshot) return migratedMemorySnapshot;
	const base = new Database(':memory:', { create: true, strict: true });
	try {
		base.run('PRAGMA foreign_keys = ON');
		migrate(base);
		migratedMemorySnapshot = base.serialize();
		return migratedMemorySnapshot;
	} finally {
		base.close();
	}
}

const DISK_PRAGMAS = [
	'journal_mode = WAL',
	// Crash-safe in WAL mode (syncs on checkpoints instead of every commit) and recommended by Litestream.
	'synchronous = NORMAL',
	'foreign_keys = ON',
	'busy_timeout = 5000',
	// Keep temp B-trees/sorts in RAM, give hot queries a 64 MiB page cache, and mmap up to 256 MiB.
	'temp_store = MEMORY',
	'cache_size = -64000',
	'mmap_size = 268435456',
] as const;

/**
 * Open the platform database. Migrations are forward-only and tracked in `yoal_migrations`.
 * SQL is embedded at build time (`src/migrations.ts`) so the bundled control plane does not need
 * a migrations directory next to it. Better Auth runs its own stream in the control plane.
 */
export function createDb(options: OpenOptions) {
	if (options.path === ':memory:') {
		const sqlite =
			options.migrate !== false
				? Database.deserialize(getMigratedMemorySnapshot(), { strict: true })
				: new Database(':memory:', { create: true, strict: true });
		sqlite.run('PRAGMA foreign_keys = ON');
		sqlite.run('PRAGMA temp_store = MEMORY');
		return { sqlite, db: drizzle(sqlite, { schema }) };
	}
	if (options.readonly) {
		const sqlite = new Database(options.path, { readonly: true, create: false, strict: true });
		sqlite.run('PRAGMA busy_timeout = 5000');
		sqlite.run('PRAGMA query_only = ON');
		sqlite.run('PRAGMA temp_store = MEMORY');
		return { sqlite, db: drizzle(sqlite, { schema }) };
	}
	mkdirSync(dirname(options.path), { recursive: true });
	const sqlite = new Database(options.path, { create: true, strict: true });
	for (const pragma of DISK_PRAGMAS) sqlite.run(`PRAGMA ${pragma}`);
	if (options.migrate !== false) migrate(sqlite);
	// Statistics for the planner (sqlite_stat1) on the low-cardinality status columns and the
	// multi-column indexes. Bounded by analysis_limit; a no-op when the stats are already fresh.
	// Best effort: a busy or read-only file must not stop the database from opening.
	try {
		sqlite.run('PRAGMA analysis_limit = 1000');
		sqlite.run('PRAGMA optimize');
	} catch {
		// The planner works without fresh statistics.
	}
	return { sqlite, db: drizzle(sqlite, { schema }) };
}

/**
 * S2 finding 1 (CONTROL-STANDBY-BUILD P2): a standby following `litestream restore -f` may only
 * open `yoal.db` read-only once SQLite header byte 18 (file format write version) is `1` (legacy
 * rollback journal mode, which Litestream writes for followers). A WAL-mode file has byte 18 = `2`.
 */
export function isSqliteRollbackHeader(path: string): boolean {
	try {
		if (!existsSync(path)) return false;
		const fd = openSync(path, 'r');
		try {
			const header = Buffer.alloc(20);
			const read = readSync(fd, header, 0, 20, 0);
			if (read < 20) return false;
			if (header.subarray(0, 16).toString('utf8') !== 'SQLite format 3\0') return false;
			return header[18] === 1;
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

/** Synchronously wait up to `timeoutMs` for `path` to appear with SQLite rollback header byte 18 === 1. */
export function waitForRollbackHeader(path: string, timeoutMs = 15_000): boolean {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (isSqliteRollbackHeader(path)) return true;
		Bun.sleepSync(200);
	}
	return isSqliteRollbackHeader(path);
}

/**
 * The platform database file, keeping an install that predates the Yoal rename on its data.
 * `yoal.db` is used from now on; a data directory that only has the old `skiff.db` keeps it. When
 * a failed upgrade left an empty `yoal.db` beside a populated `skiff.db`, the populated one wins.
 */
export function platformDbPath(dataDir: string): string {
	const current = `${dataDir}/yoal.db`;
	const legacy = `${dataDir}/skiff.db`;
	try {
		if (!existsSync(legacy)) return current;
		if (!existsSync(current)) return legacy;
		if (hasSetupUser(current) || !hasSetupUser(legacy)) return current;
		return legacy;
	} catch {
		// A read-only or missing data directory: `createDb` reports the real error.
		return current;
	}
}

/** True when the file holds a Better Auth `user` row, i.e. an install that has been set up. */
function hasSetupUser(path: string): boolean {
	try {
		const db = new Database(path, { readonly: true, create: false, strict: true });
		try {
			const hasTable = db
				.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user'")
				.get();
			if (!hasTable) return false;
			return Boolean(db.query('SELECT 1 FROM user LIMIT 1').get());
		} finally {
			db.close();
		}
	} catch {
		return false;
	}
}

function adoptLegacyMigrations(sqlite: Database): void {
	const existing = new Set(
		sqlite
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('skiff_migrations', 'yoal_migrations')",
			)
			.all()
			.map((row) => row.name),
	);
	if (!existing.has('skiff_migrations')) return;
	if (!existing.has('yoal_migrations')) {
		sqlite.run('ALTER TABLE skiff_migrations RENAME TO yoal_migrations');
		return;
	}
	sqlite.run(
		'INSERT OR IGNORE INTO yoal_migrations (id, applied_at) SELECT id, applied_at FROM skiff_migrations',
	);
}

export function migrate(sqlite: Database): string[] {
	adoptLegacyMigrations(sqlite);
	sqlite.run(
		'CREATE TABLE IF NOT EXISTS yoal_migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)',
	);
	const applied = new Set(
		sqlite.query<{ id: string }, []>('SELECT id FROM yoal_migrations').all().map((row) => row.id),
	);
	const insertApplied = sqlite.query('INSERT INTO yoal_migrations (id, applied_at) VALUES (?, ?)');
	const ran: string[] = [];
	for (const migration of migrations) {
		if (applied.has(migration.id)) continue;
		const aliases = migrationAliases[migration.id] ?? [];
		const matchedAlias = aliases.find((alias) => applied.has(alias));
		if (matchedAlias) {
			insertApplied.run(migration.id, Date.now());
			applied.add(migration.id);
			ran.push(`${migration.id} (already applied as ${matchedAlias})`);
			continue;
		}
		sqlite.transaction(() => {
			sqlite.run(migration.sql);
			insertApplied.run(migration.id, Date.now());
		})();
		ran.push(migration.id);
	}
	return ran;
}

/** Reset helper for tests / the monthly restore drill. */
export function truncateAll(sqlite: Database): void {
	const tables = sqlite
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'yoal_migrations'",
		)
		.all();
	sqlite.run('PRAGMA foreign_keys = OFF');
	try {
		sqlite.transaction(() => {
			for (const { name } of tables) sqlite.run(`DELETE FROM "${name}"`);
		})();
	} finally {
		sqlite.run('PRAGMA foreign_keys = ON');
	}
}

/**
 * The identity process's own database (docs/IAM.md §11.2, I27). One file per node, not per pool,
 * so a pool can move between nodes by syncing one projection; the auth tables are the existing
 * `user_pool_*` migrations. It is separate from the control plane's `yoal.db`, which must never
 * hold tenant users, and Litestream replicates it independently (`scripts/litestream-identity.yml`).
 *
 * `identity_pools` is the sync marker: the node's agent pushes the non-secret projection from
 * desired state, and the app mirrors it into `user_pools`/`user_pool_clients`, which is what
 * `UserPoolService` and `UserPoolEngineService` already read. Keeping the marker table makes the
 * last applied host/issuer/generation visible to an operator without inferring it from auth rows.
 */
export function openIdentityDb(options: OpenOptions) {
	const opened = createDb(options);
	opened.sqlite.run(`
CREATE TABLE IF NOT EXISTS identity_pools (
  pool_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  host TEXT NOT NULL,
  issuer TEXT NOT NULL,
  generation INTEGER NOT NULL,
  synced_at INTEGER NOT NULL
)`);
	return opened;
}
