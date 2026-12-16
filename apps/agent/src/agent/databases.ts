/**
 * Managed database task loops: backups, PITR, pooler restarts, replication, durability, rotations,
 * credentials. Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

export const databaseMethods = {
	/** Dump/restore tasks run beside the normal reconcile loop; they never block static serving. */
	async databaseBackupLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				let running: Set<string> | null = null;
				const isRunning = (id: string): boolean => {
					if (!running) {
						running = new Set<string>();
						for (const report of this.workloads.currentReports()) {
							if (report.status === 'running') running.add(report.id);
						}
					}
					return running.has(id);
				};
				await this.databaseBackups.runOnce(state, isRunning, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Database backup task failed: ${errorText(error)}`);
			}
		}
	},

	/** PITR tasks are additive to the logical backup loop and only exist when the flag is on. */
	async databasePitrLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state || state.databasePitrTasks.length === 0) continue;
			try {
				// Ready = desired activation applied and the last report is running. A replica has no
				// held monitor, so the stats sampler's `databaseTargets()` must not be the source.
				const ready = this.workloads.readyWorkloadIds();
				await this.databasePitr.runOnce(
					state,
					(id) => ready.has(id),
					this.shutdownController.signal,
				);
			} catch (error) {
				log('warn', `Database PITR task failed: ${errorText(error)}`);
			}
		}
	},

	async databasePoolerRestartLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				await this.databasePoolerRestarts.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Database pooler restart failed: ${errorText(error)}`);
			}
		}
	},

	/** Interrupt `databaseReplicationLoop()`'s 5 s sleep (HA-FAST H37). */
	wakeReplication(this: AgentRuntime): void {
		this.replicationWake.notify();
	},

	async databaseReplicationLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			// A wake that arrived while the last pass ran is not lost: `waitFor` returns immediately.
			await this.replicationWake.waitFor(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				await this.databaseReplication.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Database replication task failed: ${errorText(error)}`);
			}
		}
	},

	async databaseDurabilityLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(2_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				if (this.memberPeer.ready && !this.memberArbiter.ready()) {
					await this.memberArbiter.sync(
						(path, init) => this.control.request(path, init),
						this.config.nodeToken,
						this.shutdownController.signal,
					);
				}
				await this.databaseDurability.runOnce(state, this.shutdownController.signal);
				await this.databaseMember.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Database durability task failed: ${errorText(error)}`);
			}
		}
	},

	async databaseRotationLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				await this.databaseRotations.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Database rotation task failed: ${errorText(error)}`);
			}
		}
	},

	async databaseCredentialLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				await this.databaseCredentials.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Database credential task failed: ${errorText(error)}`);
			}
			// Read-only studio principals (plan 22 track G) ride the same loop.
			try {
				await this.studioPrincipals.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Studio principal task failed: ${errorText(error)}`);
			}
		}
	},
};

export type DatabaseMethods = typeof databaseMethods;
