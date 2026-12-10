/**
 * Synchronises the isolated `yoal-dataplane.service` unit from `yoal-agent` (docs/HA-PLANES.md H30).
 *
 * Writes `/var/lib/yoal/agent/dataplane-state.json` atomically (`tmp` + `rename`, mode 0640),
 * ensures the unit is started through the helper's fixed `POST /v1/dataplane/start` verb, and
 * notifies `yoal-dataplane` over `/run/yoal/dataplane.sock` (`POST /reload`).
 *
 * Crucially, when `yoal-agent` shuts down or restarts, `DataplaneSync` NEVER stops
 * `yoal-dataplane.service` — active DB connections and replication streams survive untouched (I18).
 */
import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import {
	DEFAULT_DATAPLANE_SOCKET,
	DEFAULT_DATAPLANE_STATE,
	type DataplaneState,
	type DataplaneStatus,
} from './dataplane.ts';

export interface DataplaneHelper {
	dataplaneStart(): Promise<void>;
	dataplaneStop(): Promise<void>;
	/** Restart the unit on the installed release; absent on older helpers. */
	dataplaneRestart?(): Promise<void>;
}

export interface DataplaneSyncOptions {
	statePath?: string;
	socketPath?: string;
	helper?: DataplaneHelper;
	/**
	 * This agent's build. The dataplane outlives agent restarts on purpose (I18), so after an update
	 * it still runs the old code; a dataplane reporting another build is restarted once onto this
	 * one (the agent and the dataplane ship as one binary).
	 */
	version?: string;
	log?: (level: 'info' | 'warn', message: string) => void;
}

export function dataplaneStateDigest(input: Omit<DataplaneState, 'digest' | 'writtenAt'>): string {
	return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export class DataplaneSync {
	private lastDigest: string | null = null;
	private started = false;
	private readonly statePath: string;
	private readonly socketPath: string;
	private readonly helper: DataplaneHelper | null;
	private readonly version: string | null;
	/** The build a restart was last asked for, so a dataplane that stays behind is not restarted in a loop. */
	private restartedFor: string | null = null;
	private readonly log: (level: 'info' | 'warn', message: string) => void;

	constructor(options: DataplaneSyncOptions = {}) {
		this.statePath = options.statePath ?? DEFAULT_DATAPLANE_STATE;
		this.socketPath = options.socketPath ?? DEFAULT_DATAPLANE_SOCKET;
		this.helper = options.helper ?? null;
		this.version = options.version ?? null;
		this.log = options.log ?? (() => undefined);
	}

	/** Write snapshot, ensure `yoal-dataplane.service` is running, and trigger in-place reload. */
	async apply(payload: Omit<DataplaneState, 'digest' | 'writtenAt'>): Promise<DataplaneStatus | null> {
		const digest = dataplaneStateDigest(payload);
		const changed = digest !== this.lastDigest || !existsSync(this.statePath);
		if (changed) {
			const snapshot: DataplaneState = {
				...payload,
				digest,
				writtenAt: new Date().toISOString(),
			};
			await fs.mkdir(dirname(this.statePath), { recursive: true, mode: 0o755 });
			const tmp = `${this.statePath}.tmp.${process.pid}`;
			await fs.writeFile(tmp, JSON.stringify(snapshot), { mode: 0o640 });
			await fs.rename(tmp, this.statePath);
			this.lastDigest = digest;
		}

		// Ensure the unit is running (idempotent; starts if stopped).
		let live = await this.probeStatus();
		if (!live && this.helper) {
			try {
				await this.helper.dataplaneStart();
				this.started = true;
				live = await this.waitForSocket(5_000);
			} catch (error) {
				this.log(
					'warn',
					`Could not start yoal-dataplane: ${error instanceof Error ? error.message : String(error)}`,
				);
				return null;
			}
		}
		if (!live) return null;

		if (this.version && live.version !== this.version && this.restartedFor !== this.version && this.helper?.dataplaneRestart) {
			this.restartedFor = this.version;
			this.log('info', `Restarting yoal-dataplane onto ${this.version} (it runs ${live.version})`);
			try {
				await this.helper.dataplaneRestart();
				live = (await this.waitForSocket(10_000)) ?? live;
			} catch (error) {
				this.log('warn', `Could not restart yoal-dataplane: ${error instanceof Error ? error.message : String(error)}`);
			}
		}

		if (changed || live.digest !== digest) {
			const reloaded = await this.reload();
			if (reloaded) return reloaded;
		}
		return live;
	}

	/** Stop the isolated unit only when the feature flag is explicitly turned off. */
	async disable(): Promise<void> {
		if (!this.started && !existsSync(this.socketPath)) return;
		try {
			await this.helper?.dataplaneStop();
			this.started = false;
			this.lastDigest = null;
			this.log('info', 'Stopped yoal-dataplane (AGENT_DATAPLANE disabled)');
		} catch (error) {
			this.log(
				'warn',
				`Could not stop yoal-dataplane: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	async probeStatus(): Promise<DataplaneStatus | null> {
		if (!existsSync(this.socketPath)) return null;
		try {
			const response = await fetch('http://localhost/status', {
				unix: this.socketPath,
				signal: AbortSignal.timeout(2_000),
			} as RequestInit);
			if (!response.ok) return null;
			return (await response.json()) as DataplaneStatus;
		} catch {
			return null;
		}
	}

	private async reload(): Promise<DataplaneStatus | null> {
		try {
			const response = await fetch('http://localhost/reload', {
				method: 'POST',
				unix: this.socketPath,
				signal: AbortSignal.timeout(5_000),
			} as RequestInit);
			if (!response.ok) return null;
			const body = (await response.json()) as { ok?: boolean; status?: DataplaneStatus };
			return body.ok && body.status ? body.status : null;
		} catch {
			return null;
		}
	}

	private async waitForSocket(timeoutMs: number): Promise<DataplaneStatus | null> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const status = await this.probeStatus();
			if (status) return status;
			await new Promise((resolve) => setTimeout(resolve, 150));
		}
		return null;
	}
}
