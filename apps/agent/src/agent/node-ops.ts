/**
 * Node operations: agent.env settings, run-lease self-fencing, link tests, node updates and the
 * offline drill. Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import { nodeDrillPollSchema } from '@yoal/contracts';
import { runOfflineDrillLoop } from '../offline-drill.ts';
import { leaseState } from '../run-lease.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

export const nodeOpsMethods = {
	/** The dashboard's agent.env settings: applying one restarts this process (through the helper). */
	async nodeEnvLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(15_000, this.shutdownController.signal);
			if (!this.running) break;
			await this.nodeEnv.reconcile(this.desired).catch((error) => log('warn', `Agent settings: ${errorText(error)}`));
		}
	},

	/**
	 * Self-fencing (docs/CLUSTERING.md §8.4). Whenever the set of leased workloads this node must
	 * hold back changes (a lease ran out, or contact came back), converge once from the desired
	 * state already in hand: the runtime removes the fenced units, or starts them again.
	 */
	async runLeaseLoop(this: AgentRuntime): Promise<void> {
		await this.runLease.load();
		while (this.running) {
			const state = this.desired;
			if (state && (state.workloads.length > 0 || this.fencedKey !== '')) {
				const { fenced } = leaseState(state, this.runLease);
				const key = fenced.join(',');
				if (key !== this.fencedKey) {
					this.fencedKey = key;
					if (fenced.length > 0)
						log('warn', `No contact with the control plane for ${this.runLease.silentSeconds() ?? '?'} s: stopping ${fenced.length} leased workload(s) so they cannot run twice`);
					else log('info', 'Contact with the control plane is back: leased workloads may run again');
					await this.workloads.converge(state, this.shutdownController.signal).catch((error) => {
						log('warn', `Applying the run-lease change failed: ${errorText(error)}`);
						// Try again on the next pass rather than believing it was applied.
						this.fencedKey = '\u0000';
					});
				}
			}
			await sleep(3_000, this.shutdownController.signal);
		}
	},

	/**
	 * Links to the other nodes (docs/CLUSTERING.md §4.6): pick up link tests quickly, and sample a
	 * round trip to every peer about twice a minute. Both run beside the reconcile loop.
	 */
	async linkTestLoop(this: AgentRuntime): Promise<void> {
		let lastSampleAt = 0;
		while (this.running) {
			await sleep(2_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			this.linkTests.runOnce(state);
			if (Date.now() - lastSampleAt < 30_000) continue;
			lastSampleAt = Date.now();
			void this.linkTests.sample(state).catch((error) => {
				log('warn', `Link sampling failed: ${errorText(error)}`);
			});
		}
		this.linkTests.stop();
	},

	/** Dashboard node updates (D99); its own loop because a download can take minutes. */
	async nodeUpdateLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(10_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			try {
				await this.nodeUpdate.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Node update failed: ${errorText(error)}`);
			}
			try {
				await this.controlRollback.runOnce(state, this.shutdownController.signal);
			} catch (error) {
				log('warn', `Control-plane rollback failed: ${errorText(error)}`);
			}
		}
	},

	/**
	 * Offline drills (D235, D500): parks with zero wakeups while no drill is active, wakes at once
	 * when `pullDesiredState` arms a drill, and asks the control plane every `nodeDrillLimits.pollMs`
	 * (5 s) whether it was cancelled while sleeping at most 1 s to notice `endsAt`.
	 */
	async offlineDrillLoop(this: AgentRuntime): Promise<void> {
		await runOfflineDrillLoop(
			{
				drill: this.offlineDrill,
				poll: async (signal) => {
					const response = await this.control.request('/api/agent/drill', {
						headers: { authorization: `Bearer ${this.config.nodeToken}`, accept: 'application/json' },
						signal,
					});
					if (!response.ok) {
						await response.body?.cancel();
						return undefined;
					}
					const parsed = nodeDrillPollSchema.safeParse(await response.json());
					return parsed.success ? parsed.data.drill : undefined;
				},
				onStart: () => {
					void this.refreshIngressHealth().catch(() => undefined);
				},
				onEnd: () => {
					log('info', 'Offline drill over: heartbeats and desired-state pulls resume');
					void this.refreshIngressHealth().catch(() => undefined);
				},
			},
			this.shutdownController.signal,
		);
	},
};

export type NodeOpsMethods = typeof nodeOpsMethods;
