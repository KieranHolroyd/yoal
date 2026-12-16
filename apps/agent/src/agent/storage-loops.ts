/**
 * Volumes and storage: share and disk mounts, pools, volume profiles, app volumes and bucket
 * reconcile. Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import type { DesiredState } from '@yoal/contracts';
import { STORAGE_RECONCILE_INTERVAL_MS } from '../storage-admin.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

export const storageMethods = {
	/** Mount missing shares and unmount removed ones; a change refreshes the volume inventory. */
	async convergeShareMounts(this: AgentRuntime, state: DesiredState): Promise<void> {
		try {
			// Share linking keys off the inventory, so re-read it on the next heartbeat.
			if (await this.shareMounts.runOnce(state, this.shutdownController.signal)) this.volumeInventoryAt = 0;
		} catch (error) {
			log('error', `Share mount converge failed: ${errorText(error)}`);
		}
	},

	/** Mount missing partitions and unmount removed ones; a change refreshes the volume inventory. */
	async convergeDiskMounts(this: AgentRuntime, state: DesiredState): Promise<void> {
		try {
			// Adoption keys off the inventory, so re-read it on the next heartbeat.
			if (await this.diskMounts.runOnce(state, this.shutdownController.signal)) this.volumeInventoryAt = 0;
		} catch (error) {
			log('error', `Partition mount converge failed: ${errorText(error)}`);
		}
	},

	/** Re-check share and disk mounts between reconciles: retries failures, notices drops. */
	async shareMountLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(15_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			if (state.shareMounts.length > 0 || state.shareUnmounts.length > 0) await this.convergeShareMounts(state);
			if (state.diskMounts.length > 0 || state.diskUnmounts.length > 0) await this.convergeDiskMounts(state);
		}
	},

	/**
	 * Disk pools (docs/POOLFS.md §7): converge through the helper, refresh status for the
	 * heartbeat, and start the next speed test. Nothing happens while `pools` is absent.
	 */
	async poolLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(10_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state || state.pools === undefined) continue;
			// A disk that is not mounted yet fails its pool's apply; the next round retries it.
			await this.pools.reconcile(state, this.shutdownController.signal);
			void this.pools.runBench(state, this.shutdownController.signal)?.catch((error) => {
				log('warn', `Pool speed test failed: ${errorText(error)}`);
			});
		}
	},

	/** Starts the next storage benchmark; it runs in the background and reports in the heartbeat. */
	async volumeProfileLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state || state.volumeProfileTasks.length === 0) continue;
			void this.volumeProfiles.runOnce(state, this.shutdownController.signal)?.catch((error) => {
				log('warn', `Volume profile round failed: ${errorText(error)}`);
			});
		}
	},

	/** App-volume work beside the reconcile loop; snapshots and restores run in the background. */
	async appVolumeLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				await this.appVolumes.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `App volume round failed: ${errorText(error)}`);
			}
		}
	},

	/**
	 * Bucket and scoped-key convergence (S4, S8). Desired-state changes also trigger a round at
	 * the end of `converge`, so this loop is the repair/retry path.
	 */
	async storageAdminLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			try {
				await this.storageAdmin.reconcile();
			} catch (error) {
				log('warn', `Storage reconcile failed: ${errorText(error)}`);
			}
			if (!this.running) break;
			await sleep(STORAGE_RECONCILE_INTERVAL_MS, this.shutdownController.signal);
		}
	},
};

export type StorageMethods = typeof storageMethods;
