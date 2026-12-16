/**
 * The reconcile loop and desired-state long-poll, plus what a fresh pull applies at once (studio,
 * console, ingress secrets). Methods of `AgentRuntime`, attached to its prototype in
 * agent-runtime.ts.
 */

import {
	desiredStateSchema,
	ingressActivationSchema,
	type DesiredState,
	type NodeStudioDesired,
	type NodeContainerConsoleDesired,
} from '@yoal/contracts';
import { ConsoleFront, controlPlaneConsoleActivationFetcher } from '../console-front.ts';
import { desiredStateEtag, desiredStateRequest } from '../state.ts';
import type { StudioFront } from '../studio/front.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

/** Refresh the ingress activation every six hours; retry a failed first fetch after a minute. */
const INGRESS_SECRETS_REFRESH_MS = 6 * 60 * 60 * 1000;
const INGRESS_SECRETS_RETRY_MS = 60_000;
// Bun's default idle timeout on the control plane is 10 s (adapter-bun CONNECTION_IDLE_TIMEOUT),
// so hold well under it. The server caps `wait` at 25 s for installs that raise the timeout.
const LONG_POLL_SECONDS = 8;
const LONG_POLL_TIMEOUT_MS = (LONG_POLL_SECONDS + 10) * 1_000;

export const desiredStateMethods = {
	async reconcileLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			if (
				this.desired &&
				(this.convergedVersion !== this.desired.version || this.workloads.needsRetry()) &&
				!this.pullBeforeConverge
			) {
				try {
					await this.converge(this.desired);
					this.reconcileBackoff.reset();
				} catch (error) {
					if (!this.running) break;
					this.reconcileFailures += 1;
					log('error', `Reconcile v${this.desired.version} failed: ${errorText(error)}`);
					// Do not get stuck retrying a stale state forever: pull once before trying
					// again, so a newer desired state can supersede a broken release URL.
					this.pullBeforeConverge = true;
					await sleep(this.reconcileBackoff.next(), this.shutdownController.signal);
				}
				continue;
			}

			try {
				// After a failed converge, pull unconditionally: the version may not have changed, but
				// a fresh copy carries freshly presigned release URLs (the old ones expire after 1 h).
				const force = this.pullBeforeConverge;
				const started = Date.now();
				const changed = await this.pullDesiredState(force);
				this.pullBeforeConverge = false;
				this.reconcileBackoff.reset();
				if (!changed) {
					// A control plane that supports long-poll holds the request. If it answered instantly
					// (304 without holding), fall back to the documented 10 s poll interval.
					const elapsed = Date.now() - started;
					// The activation is refreshed on a timer even when desired state does not change
					// (H20: on start, on a generation change and every six hours); the guard inside
					// makes this a no-op until the interval elapses.
					if (this.desired?.ingress) await this.syncIngressSecrets(this.desired);
					await sleep(elapsed < 2_000 ? 10_000 : 250, this.shutdownController.signal);
				}
			} catch (error) {
				if (!this.running) break;
				this.reconcileFailures += 1;
				log('warn', `Desired-state pull failed: ${errorText(error)}`);
				await sleep(this.reconcileBackoff.next(), this.shutdownController.signal);
			}
		}
	},

	async pullDesiredState(this: AgentRuntime, force = false): Promise<boolean> {
		// Dark for a drill: keep serving the state in hand, as a partitioned node would. Two seconds
		// so the reconcile loop takes the short sleep and pulls promptly once the drill ends.
		if (this.offlineDrill.active(Date.now())) {
			await sleep(2_000, this.shutdownController.signal);
			return false;
		}
		const headers: Record<string, string> = {
			authorization: `Bearer ${this.config.nodeToken}`,
			accept: 'application/json',
		};
		const request = desiredStateRequest({
			etag: this.desiredEtag ?? (this.desired ? desiredStateEtag(this.desired) : null),
			force,
			pulledThisRun: this.desiredPulledThisRun,
			longPollSeconds: LONG_POLL_SECONDS,
		});
		if (request.ifNoneMatch) headers['if-none-match'] = request.ifNoneMatch;

		const timeout = AbortSignal.timeout(LONG_POLL_TIMEOUT_MS);
		const signal = AbortSignal.any([this.shutdownController.signal, timeout]);

		let response: Response;
		try {
			response = await this.control.request(
				`/api/agent/desired-state?wait=${request.waitSeconds}`,
				{ headers, signal },
			);
		} catch (error) {
			// A long-poll that outlived our client timeout is harmless: just ask again.
			if (error instanceof Error && error.name === 'TimeoutError') return false;
			throw error;
		}

		if (response.status === 304) return false;
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(`desired-state -> ${response.status}${text ? `: ${text}` : ''}`);
		}

		const value: unknown = await response.json();
		const parsed = desiredStateSchema.safeParse(value);
		if (!parsed.success) {
			throw new Error(`desired-state failed validation: ${parsed.error.message}`);
		}
		const state = parsed.data;
		if (state.nodeId !== this.config.nodeId) {
			throw new Error(`desired-state is for node ${state.nodeId}, not ${this.config.nodeId}`);
		}
		// W9: persist the epoch before applying anything at it, and refuse a lower one outright.
		if (state.control) {
			const control = await this.control.apply(state.control);
			if (!control.ok) {
				this.control.refuseCurrent();
				throw new Error(control.reason);
			}
		}

		const etagHeader = response.headers.get('etag') ?? desiredStateEtag(state);
		// Same version as the cache but different content: the cache lost fields this build applies.
		const content = (value: DesiredState) => JSON.stringify({ ...value, generatedAt: '' });
		if (!this.desiredPulledThisRun && this.desired && content(this.desired) !== content(state))
			this.convergedVersion = null;
		this.desired = state;
		this.desiredEtag = etagHeader;
		this.desiredPulledThisRun = true;
		// HA-FAST H37 (D300): a promotion or rewind starts now, not after the loop's 5 s sleep.
		if ((state.databaseReplicaPromotions?.length ?? 0) > 0 || (state.databaseReplicaRewinds?.length ?? 0) > 0)
			this.wakeReplication();
		// Armed only from a fresh pull, never the cache, so restarting the agent ends a drill.
		if (this.offlineDrill.arm(state.offlineDrill, Date.now()))
			log(
				'warn',
				`Offline drill ${state.offlineDrill!.id}: going dark to the control plane for ${Math.round(this.offlineDrill.remainingMs(Date.now()) / 1000)} s (no heartbeats, no pulls, ingress probe unready). Restart the agent to end it here.`,
			);
		this.applyStudio(state.studio);
		this.applyConsole(state.containerConsole);
		this.mail.apply(state.mail);
		this.poolIdentity.apply(state.identity);
		await this.aiGatewaySync.apply(state.aiGateway).catch((err) => {
			log('warn', `Could not write AI gateway state: ${errorText(err)}`);
		});
		await this.syncIngressSecrets(state);
		try {
			await this.store.write(state, etagHeader);
		} catch (error) {
			// Serving from the in-memory copy still works; the next pull will retry the cache write.
			log('warn', `Could not cache desired state: ${errorText(error)}`);
		}
		log('info', `Pulled desired state v${state.version} (${state.routes.length} routes)`);
		return true;
	},

	/**
	 * Point the studio front at the desired port and live sessions. Updates are serialised and
	 * never block convergence; the front module is imported only once a studio is enabled.
	 */
	applyStudio(this: AgentRuntime, desired: NodeStudioDesired | null): void {
		if (!desired && !this.studioFront) return;
		this.studioFront ??= import('../studio/front.ts').then(
			({ StudioFront, controlPlaneActivationFetcher }) =>
				new StudioFront({
					fetchActivation: controlPlaneActivationFetcher({
						controlUrl: this.config.controlUrl,
						nodeToken: this.config.nodeToken,
						signal: this.shutdownController.signal,
					}),
					helper: this.helper,
					log,
				}),
		);
		const front = this.studioFront;
		this.studioUpdates = this.studioUpdates
			.then(async () => (await front).update(desired))
			.catch((error: unknown) => log('error', `Studio front update failed: ${errorText(error)}`));
	},

	/** Open, move or close the container console front (D127). Never blocks convergence. */
	applyConsole(this: AgentRuntime, desired: NodeContainerConsoleDesired | null): void {
		if (!desired && !this.consoleFront) return;
		this.consoleFront ??= new ConsoleFront({
			fetchActivation: controlPlaneConsoleActivationFetcher({
				controlUrl: this.config.controlUrl,
				nodeToken: this.config.nodeToken,
				signal: this.shutdownController.signal,
			}),
			helper: this.helper,
			log,
		});
		try {
			this.consoleFront.update(desired);
		} catch (error) {
			log('error', `Container console front update failed: ${errorText(error)}`);
		}
	},

	/**
	 * Fetch the ingress activation when this node has the public payload and the cached copy is
	 * old or missing (HA-PLAN H20, G8). A failure keeps the cached or env value and retries in a
	 * minute; it must never stop a site serving. The secrets never enter desired state or logs.
	 */
	async syncIngressSecrets(this: AgentRuntime, state: DesiredState): Promise<void> {
		if (!state.ingress) return;
		const now = Date.now();
		const refresh = now - this.ingressSecretsAt;
		if (this.ingressSecrets && refresh < INGRESS_SECRETS_REFRESH_MS) return;
		if (!this.ingressSecrets && refresh < INGRESS_SECRETS_RETRY_MS && this.ingressSecretsAt > 0) return;
		try {
			const response = await fetch(`${this.config.controlUrl}/api/agent/ingress/activation`, {
				headers: {
					authorization: `Bearer ${this.config.nodeToken}`,
					accept: 'application/json',
				},
				signal: AbortSignal.timeout(10_000),
			});
			if (!response.ok) {
				const text = await response.text().catch(() => '');
				throw new Error(`ingress activation -> ${response.status}${text ? `: ${text}` : ''}`);
			}
			this.ingressSecrets = ingressActivationSchema.parse(await response.json());
			this.ingressSecretsAt = now;
			try {
				this.ingressSecretsStore.save(this.ingressSecrets);
			} catch (error) {
				log('warn', `Could not cache ingress secrets: ${errorText(error)}`);
			}
			this.ingressSecretsWarned = false;
		} catch (error) {
			this.ingressSecretsAt = now;
			if (!this.ingressSecretsWarned) log('warn', `Ingress activation failed: ${errorText(error)}`);
			this.ingressSecretsWarned = true;
		}
	},
};

export type DesiredStateMethods = typeof desiredStateMethods;
