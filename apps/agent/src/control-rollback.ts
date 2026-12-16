import { readFile } from 'node:fs/promises';
import type { ControlRollbackResult, ControlRollbackTask, DesiredState } from '@yoal/contracts';
import { atomicWriteFile } from './state.ts';

/**
 * Applies `controlRollback` from desired state (D450): the dashboard's one-click platform rollback.
 * The control plane being rolled back never runs it. This agent hands it to the helper's fixed
 * `control/rollback` verb, which starts `yoal-update-self rollback` as its own transient unit and
 * answers at once; the updater then swaps the releases, restarts this agent too, and writes the
 * status the dashboard shows.
 *
 * Each generation is handed over once. The attempt is written before the helper is called, so an
 * agent restarted by the rollback itself never starts it a second time. The result (started, or
 * the helper's refusal) rides the next heartbeat until the control plane accepted it.
 */

export interface HelperControlRollbackApi {
	rollbackControlPlane(input: Omit<ControlRollbackTask, 'generation'>, signal?: AbortSignal): Promise<{ unit: string }>;
}

interface Attempt {
	generation: number;
	started?: boolean;
	error?: string;
	reported?: boolean;
}

export interface ControlRollbackRunnerOptions {
	helper: HelperControlRollbackApi;
	/** `${dataDir}/control-rollback.json`. */
	statePath: string;
	log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export class ControlRollbackRunner {
	private readonly log: NonNullable<ControlRollbackRunnerOptions['log']>;
	private pending: ControlRollbackResult | null = null;
	private running = false;

	constructor(private readonly options: ControlRollbackRunnerOptions) {
		this.log = options.log ?? (() => undefined);
	}

	pendingResult(): ControlRollbackResult | null {
		return this.pending;
	}

	/** After the control plane accepted a heartbeat carrying `result`. */
	async acknowledge(result: ControlRollbackResult | null): Promise<void> {
		if (!result || this.pending !== result) return;
		this.pending = null;
		const attempt = await this.read();
		if (attempt?.generation === result.generation) await this.write({ ...attempt, reported: true });
	}

	async runOnce(state: DesiredState, signal?: AbortSignal): Promise<void> {
		const task = state.controlRollback;
		if (!task || this.running) return;
		const attempt = await this.read();
		if (attempt && attempt.generation >= task.generation) {
			// Handed over before (maybe by this agent before the rollback restarted it): report once.
			if (!attempt.reported && !this.pending && attempt.generation === task.generation)
				this.pending = { generation: task.generation, started: attempt.started === true, ...(attempt.error ? { error: attempt.error } : {}) };
			return;
		}
		this.running = true;
		try {
			await this.write({ generation: task.generation });
			this.log('info', `Rolling the control plane back to ${task.toVersion} (database: ${task.database})`);
			const { unit } = await this.options.helper.rollbackControlPlane({ toVersion: task.toVersion, database: task.database }, signal);
			await this.write({ generation: task.generation, started: true });
			this.pending = { generation: task.generation, started: true };
			this.log('info', `The helper started ${unit}; the control plane and this agent restart on ${task.toVersion}`);
		} catch (error) {
			if (signal?.aborted) return;
			const message = (error instanceof Error ? error.message : String(error)).slice(0, 2_000);
			this.log('warn', `Control-plane rollback to ${task.toVersion} could not start: ${message}`);
			await this.write({ generation: task.generation, started: false, error: message });
			this.pending = { generation: task.generation, started: false, error: message };
		} finally {
			this.running = false;
		}
	}

	private async read(): Promise<Attempt | null> {
		try {
			const value = JSON.parse(await readFile(this.options.statePath, 'utf8')) as Attempt;
			return Number.isInteger(value?.generation) ? value : null;
		} catch {
			return null;
		}
	}

	private async write(attempt: Attempt): Promise<void> {
		await atomicWriteFile(this.options.statePath, `${JSON.stringify(attempt)}\n`);
	}
}
