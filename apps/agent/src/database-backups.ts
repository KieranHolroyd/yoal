import type { DatabaseBackupResult, DatabaseBackupTask, DesiredState } from '@yoal/contracts';
import type { HelperApi } from './helper-client.ts';
import { putWithLength } from './sized-upload.ts';

/**
 * Executes `databaseBackupTasks` from desired state on the node (docs/DATABASES.md §9). The helper
 * produces or consumes the dump; this runner uploads it to (or streams it from) the presigned
 * object-store URL, hashes the uploaded bytes and queues a result for the next heartbeat. An upload
 * is spooled to a temporary 0600 file first, because S3/R2 need its length (`putWithLength`).
 */

export interface DatabaseBackupRunnerOptions {
	helper: Pick<HelperApi, 'dumpDatabase' | 'restoreDatabase'>;
	/** Where an upload is spooled; the agent passes `<dataDir>/tmp`. */
	spoolDir?: string;
	fetch?: typeof fetch;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class DatabaseBackupRunner {
	private readonly helper: DatabaseBackupRunnerOptions['helper'];
	private readonly spoolDir: string | undefined;
	private readonly fetch: typeof fetch;
	private readonly log: NonNullable<DatabaseBackupRunnerOptions['log']>;
	private readonly completed = new Set<string>();
	private readonly inFlight = new Set<string>();
	private readonly queued = new Map<string, DatabaseBackupResult>();

	constructor(options: DatabaseBackupRunnerOptions) {
		this.helper = options.helper;
		this.spoolDir = options.spoolDir;
		this.fetch = options.fetch ?? fetch;
		this.log = options.log ?? (() => undefined);
	}

	/** Results not yet acknowledged by an accepted heartbeat. */
	pendingResults(): DatabaseBackupResult[] {
		return [...this.queued.values()];
	}

	/** Call only after the control plane accepted the heartbeat carrying these task ids. */
	acknowledge(taskIds: readonly string[]): void {
		for (const id of taskIds) {
			this.queued.delete(id);
			this.completed.add(id);
		}
	}

	async runOnce(state: DesiredState, isRunning: (id: string) => boolean, signal: AbortSignal): Promise<void> {
		const tasks = state.databaseBackupTasks ?? [];
		if (tasks.length === 0 && this.completed.size === 0) return;
		if (this.completed.size > 0) {
			const present = new Set(tasks.map((task) => task.id));
			for (const id of [...this.completed]) if (!present.has(id)) this.completed.delete(id);
		}
		if (tasks.length === 0) return;
		await Promise.all(
			tasks.map((task) => {
				if (this.completed.has(task.id) || this.inFlight.has(task.id) || this.queued.has(task.id)) return undefined;
				if (!isRunning(task.databaseId)) return undefined;
				return this.execute(task, signal);
			}),
		);
	}

	private async execute(task: DatabaseBackupTask, signal: AbortSignal): Promise<void> {
		this.inFlight.add(task.id);
		const started = Date.now();
		try {
			if (task.action === 'backup') {
				const dump = await this.helper.dumpDatabase(task.databaseId);
				const { sizeBytes: size, sha256 } = await putWithLength({
					url: task.url,
					body: dump.body,
					contentType: 'application/octet-stream',
					...(this.spoolDir ? { spoolDir: this.spoolDir } : {}),
					fetch: this.fetch,
					signal,
				});
				this.queued.set(task.id, {
					taskId: task.id,
					action: 'backup',
					databaseId: task.databaseId,
					backupId: null,
					status: 'ok',
					sizeBytes: size,
					sha256,
				});
				this.log('info', `Backed up database ${task.databaseId} (${size} bytes) in ${Date.now() - started}ms`);
			} else {
				const download = await this.fetch(task.url, { signal });
				if (!download.ok || !download.body)
					throw new Error(`object download -> ${download.status}`);
				await this.helper.restoreDatabase(task.databaseId, download.body);
				this.queued.set(task.id, {
					taskId: task.id,
					action: 'restore',
					databaseId: task.databaseId,
					backupId: task.backupId,
					status: 'ok',
				});
				this.log('info', `Restored database ${task.databaseId} in ${Date.now() - started}ms`);
			}
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			this.queued.set(task.id, {
				taskId: task.id,
				action: task.action,
				databaseId: task.databaseId,
				backupId: task.backupId,
				status: 'failed',
				error: detail.slice(0, 2_000),
			});
			this.log('error', `Database ${task.action} ${task.databaseId} failed: ${detail}`);
		} finally {
			this.inFlight.delete(task.id);
		}
	}
}
