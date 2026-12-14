import { createDb, platformDbPath, waitForRollbackHeader } from '@yoal/db';
import { dataDir } from './config';

/**
 * True when this process runs as an enrolled warm control-plane standby (`YOAL_CONTROL_ROLE=standby`,
 * CONTROL-STANDBY-BUILD P2). A standby opens `yoal.db` read-only once Litestream's follower has
 * written a rollback-mode header (byte 18 = 1) and skips all migrations/writes. When it wins the
 * lease, the root helper (`yoal-platform-config`, action `control-promote`, D303) stops
 * `yoal-control-follow.service`, sets `YOAL_CONTROL_ROLE=primary` and restarts this unit into
 * primary read-write mode.
 */
export const isControlStandby = process.env.YOAL_CONTROL_ROLE?.trim().toLowerCase() === 'standby';

const dbPath = platformDbPath(dataDir);
if (isControlStandby) {
	waitForRollbackHeader(dbPath, 15_000);
}

/**
 * One SQLite handle shared by Better Auth (raw) and Yoal's Drizzle schema. Yoal migrations run
 * here on the primary; standbys open read-only without running either migration stream.
 */
const opened = isControlStandby
	? createDb({ path: dbPath, readonly: true, migrate: false })
	: createDb({ path: dbPath });

export const sqlite = opened.sqlite;
export const db = opened.db;

/** Better Auth's adapter needs the raw handle; the service layer uses `db`. */
export const authDatabase = sqlite;
