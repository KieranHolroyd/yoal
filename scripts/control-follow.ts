#!/usr/bin/env bun
/**
 * `yoal-control-follow.service` — Litestream 0.5 continuous follower and stall watchdog for a
 * warm control-plane standby (docs/build-plan/CONTROL-STANDBY-BUILD.md P2, docs/HA-PLANES.md P4).
 *
 * Responsibilities:
 * 1. Perform initial `litestream restore` if `<dbPath>` does not exist yet.
 * 2. Run `litestream restore -f -config <config> <dbPath>` continuously.
 * 3. Poll local `-txid` and remote replica's newest TXID every second, writing
 *    `<dataDir>/ha-control-replica.json` atomically (`tmp` + `rename`, mode 0644) with
 *    `{ restored, lagSeconds, position, remotePosition, caughtUp, updatedAt }`.
 * 4. S2 stall watchdog: if the remote replica moved ahead of local `-txid` and local `-txid`
 *    makes no progress for 10 s, kill and restart `litestream restore -f`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { controlFollowLitestream } from './release/litestream-lineage.ts';

export const DEFAULT_STALL_TIMEOUT_MS = 10_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;

export interface ReplicaStatusFile {
	restored: boolean;
	lagSeconds: number | null;
	position: string | null;
	remotePosition?: string | null;
	caughtUp?: boolean;
	updatedAt: string;
}

export interface ControlFollowDeps {
	dbPath: string;
	statusPath: string;
	configPath: string;
	litestreamBin: string;
	pollIntervalMs?: number;
	stallTimeoutMs?: number;
	now?: () => number;
	readLocalTxid?: () => string | null;
	readRemoteTxid?: () => Promise<{ txid: string | null; updatedAtMs: number | null }>;
	spawnFollow?: () => { pid: number; kill(signal?: NodeJS.Signals | number): void; exited: Promise<number> };
	initialRestore?: () => Promise<boolean>;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

/** Parse a hex TXID from Litestream 0.5's `<db>-txid` file or `litestream ltx` output. */
export function parseTxidHex(raw: string | null | undefined): bigint | null {
	if (!raw) return null;
	const match = /([0-9a-f]{1,16})/i.exec(raw.trim());
	if (!match) return null;
	try {
		return BigInt(`0x${match[1]!}`);
	} catch {
		return null;
	}
}

/** Read Litestream 0.5's local `<dbPath>-txid` file if present. */
export function readLocalTxidFile(dbPath: string): string | null {
	const txidPath = `${dbPath}-txid`;
	if (!existsSync(txidPath)) return null;
	try {
		const text = readFileSync(txidPath, 'utf8').trim();
		return text || null;
	} catch {
		return null;
	}
}

/** Atomically write `ha-control-replica.json` (`tmp` + `rename`, mode 0644). */
export function writeReplicaStatusAtomic(statusPath: string, status: ReplicaStatusFile): void {
	mkdirSync(dirname(statusPath), { recursive: true, mode: 0o755 });
	const tmp = `${statusPath}.tmp.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(status, null, 2) + '\n', { mode: 0o644 });
	renameSync(tmp, statusPath);
}

/**
 * Pure, testable controller for the Litestream follower + stall watchdog + atomic status writer.
 */
export class ControlFollowController {
	private lastLocalTxid: string | null = null;
	private stalledSinceMs: number | null = null;
	private restartCount = 0;
	private child: { pid: number; kill(signal?: NodeJS.Signals | number): void; exited: Promise<number> } | null = null;
	private stopping = false;
	private readonly now: () => number;
	private readonly stallTimeoutMs: number;
	private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void;

	constructor(private readonly deps: ControlFollowDeps) {
		this.now = deps.now ?? Date.now;
		this.stallTimeoutMs = deps.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
		this.log = deps.log ?? ((level, msg) => console[level === 'error' ? 'error' : 'log'](`[yoal-control-follow] ${level}: ${msg}`));
	}

	get restarts(): number {
		return this.restartCount;
	}

	startChild(): void {
		if (this.stopping || this.child) return;
		const spawn = this.deps.spawnFollow ?? (() => this.defaultSpawnFollow());
		const child = spawn();
		this.child = child;
		this.log('info', `Started litestream restore -f (pid=${child.pid})`);
		void child.exited.then((code) => {
			if (this.child === child) this.child = null;
			if (!this.stopping) {
				this.log('warn', `litestream restore -f exited with code ${code}; will restart on next tick`);
			}
		});
	}

	/** Run one watchdog & status-writer tick. Returns the status written to disk. */
	async tick(): Promise<ReplicaStatusFile> {
		if (!this.stopping && !this.child) {
			this.startChild();
		}

		const nowMs = this.now();
		const localTxid = (this.deps.readLocalTxid ?? (() => readLocalTxidFile(this.deps.dbPath)))();
		const remote = await (this.deps.readRemoteTxid ?? (() => this.defaultReadRemoteTxid()))().catch(() => ({
			txid: null,
			updatedAtMs: null,
		}));

		const dbExists = existsSync(this.deps.dbPath);
		const localNum = parseTxidHex(localTxid);
		const remoteNum = parseTxidHex(remote.txid);
		const behind = localNum !== null && remoteNum !== null && remoteNum > localNum;
		const caughtUp = dbExists && localNum !== null && (remoteNum === null || localNum >= remoteNum);

		// S2 stall watchdog: if remote is ahead and local TXID did not advance for `stallTimeoutMs`,
		// kill and restart `litestream restore -f`.
		if (behind) {
			if (localTxid !== this.lastLocalTxid) {
				this.lastLocalTxid = localTxid;
				this.stalledSinceMs = nowMs;
			} else if (this.stalledSinceMs === null) {
				this.stalledSinceMs = nowMs;
			} else if (nowMs - this.stalledSinceMs >= this.stallTimeoutMs) {
				this.log(
					'warn',
					`Follower stalled at txid=${localTxid} (remote=${remote.txid}) for ${Math.round((nowMs - this.stalledSinceMs) / 1000)}s; restarting litestream restore -f`,
				);
				this.restartCount += 1;
				this.stalledSinceMs = null;
				const current = this.child;
				this.child = null;
				if (current) {
					try {
						current.kill('SIGKILL');
					} catch {
						// Ignore already-exited child.
					}
				}
				if (!this.stopping) this.startChild();
			}
		} else {
			this.lastLocalTxid = localTxid;
			this.stalledSinceMs = null;
		}

		let lagSeconds: number | null = null;
		if (caughtUp) {
			lagSeconds = 0;
		} else if (dbExists) {
			try {
				const mtimeMs = statSync(this.deps.dbPath).mtimeMs;
				const refMs = remote.updatedAtMs ?? nowMs;
				lagSeconds = Math.max(0, Number(((refMs - mtimeMs) / 1000).toFixed(2)));
			} catch {
				lagSeconds = null;
			}
		}

		const status: ReplicaStatusFile = {
			restored: dbExists && localTxid !== null,
			lagSeconds,
			position: localTxid,
			remotePosition: remote.txid,
			caughtUp,
			updatedAt: new Date(nowMs).toISOString(),
		};
		writeReplicaStatusAtomic(this.deps.statusPath, status);
		return status;
	}

	async stop(): Promise<void> {
		this.stopping = true;
		const current = this.child;
		this.child = null;
		if (!current) return;
		try {
			current.kill('SIGTERM');
		} catch {
			// Ignore.
		}
		await Promise.race([current.exited, new Promise((r) => setTimeout(r, 3_000))]);
	}

	private defaultSpawnFollow() {
		const proc = Bun.spawn(
			[this.deps.litestreamBin, 'restore', '-f', '-config', this.deps.configPath, this.deps.dbPath],
			{ stdout: 'inherit', stderr: 'inherit' },
		);
		return {
			pid: proc.pid,
			kill: (sig?: NodeJS.Signals | number) => proc.kill(sig),
			exited: proc.exited,
		};
	}

	private async defaultReadRemoteTxid(): Promise<{ txid: string | null; updatedAtMs: number | null }> {
		const proc = Bun.spawn(
			[this.deps.litestreamBin, 'ltx', '-config', this.deps.configPath, this.deps.dbPath],
			{ stdout: 'pipe', stderr: 'pipe' },
		);
		const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
		if (code !== 0) return { txid: null, updatedAtMs: null };
		const lines = stdout
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l && !l.startsWith('level'));
		if (lines.length === 0) return { txid: null, updatedAtMs: null };
		const last = lines[lines.length - 1]!.split(/\s+/);
		// Litestream 0.5 `ltx` columns: level min_txid max_txid size created_at
		const maxTxid = last[2] ?? last[1] ?? null;
		const created = last[4] ? Date.parse(last[4]) : NaN;
		return {
			txid: maxTxid,
			updatedAtMs: Number.isFinite(created) ? created : null,
		};
	}
}

async function main(): Promise<void> {
	const dataDir = process.env.YOAL_DATA_DIR?.trim() || '/var/lib/yoal';
	const dbPath = process.env.YOAL_CONTROL_DB_PATH?.trim() || join(dataDir, 'yoal.db');
	const statusPath = process.env.YOAL_CONTROL_REPLICA_STATUS_PATH?.trim() || join(dataDir, 'ha-control-replica.json');
	// H41 (D304): the 0.5 lineage the primary replicates on, else the 0.3 pair (litestream-lineage.ts).
	const litestream = controlFollowLitestream({
		optDir: process.env.YOAL_OPT_DIR?.trim() || '/opt/yoal',
		etcDir: process.env.YOAL_ETC_DIR?.trim() || '/etc/yoal',
		env: process.env,
	});
	const configPath = litestream.config;
	const litestreamBin = litestream.bin;
	console.log(`[yoal-control-follow] info: Litestream ${litestream.lineage} lineage: ${litestreamBin} -config ${configPath}`);
	const pollIntervalMs = Number(process.env.YOAL_FOLLOW_POLL_MS || DEFAULT_POLL_INTERVAL_MS);
	const stallTimeoutMs = Number(process.env.YOAL_FOLLOW_STALL_MS || DEFAULT_STALL_TIMEOUT_MS);

	if (!existsSync(dbPath)) {
		console.log(`[yoal-control-follow] info: performing initial litestream restore -> ${dbPath}`);
		const init = Bun.spawnSync(
			[litestreamBin, 'restore', '-if-db-not-exists', '-if-replica-exists', '-config', configPath, dbPath],
			{ stdout: 'inherit', stderr: 'inherit' },
		);
		if (init.exitCode !== 0) {
			console.warn(`[yoal-control-follow] warn: initial restore exited ${init.exitCode}; continuing into restore -f`);
		}
	}

	const controller = new ControlFollowController({
		dbPath,
		statusPath,
		configPath,
		litestreamBin,
		pollIntervalMs,
		stallTimeoutMs,
	});

	let stopped = false;
	const shutdown = () => {
		if (stopped) return;
		stopped = true;
		void controller.stop().finally(() => process.exit(0));
	};
	process.on('SIGTERM', shutdown);
	process.on('SIGINT', shutdown);

	controller.startChild();
	while (!stopped) {
		await controller.tick().catch((err) => {
			console.error(`[yoal-control-follow] error: tick failed: ${err instanceof Error ? err.message : String(err)}`);
		});
		await Bun.sleep(pollIntervalMs);
	}
}

if (import.meta.main) {
	void main();
}
