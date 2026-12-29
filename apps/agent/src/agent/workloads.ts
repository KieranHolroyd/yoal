/**
 * Workload helpers: activation/identity/manifest fetches, cloud-shell watch, registry mirror, image
 * prune, identity and Kubernetes loops. Methods of `AgentRuntime`, attached to its prototype in
 * agent-runtime.ts.
 */

import { workloadActivationSchema, type DesiredState, type WorkloadActivation } from '@yoal/contracts';
import { parseIdentityResponse } from '../workload-identity.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

/** Unreferenced images are pruned at most this often (docs/REGISTRY.md R3). */
const IMAGE_PRUNE_INTERVAL_MS = 60 * 60_000;

export const workloadMethods = {
	/**
	 * Secret values are fetched only when a workload is (re)applied, straight from the control
	 * plane, and handed to the helper. They never touch desired-state.json (D18, D23).
	 */
	async fetchWorkloadActivation(
		this: AgentRuntime,
		id: string,
		signal: AbortSignal,
	): Promise<WorkloadActivation> {
		const response = await fetch(
			`${this.config.controlUrl}/api/agent/workloads/${encodeURIComponent(id)}/activation`,
			{
				headers: {
					authorization: `Bearer ${this.config.nodeToken}`,
					accept: 'application/json',
				},
				signal,
			},
		);
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(`workload activation -> ${response.status}${text ? `: ${text}` : ''}`);
		}
		const parsed = workloadActivationSchema.safeParse(await response.json());
		if (!parsed.success)
			throw new Error(`workload activation failed validation: ${parsed.error.message}`);
		return parsed.data;
	},

	/** A fresh workload token from the control plane, for the file or the metadata endpoint. */
	async fetchWorkloadIdentity(
		this: AgentRuntime,
		id: string,
		audience: string,
		signal?: AbortSignal,
	): Promise<ReturnType<typeof parseIdentityResponse>> {
		const query = new URLSearchParams({ audience });
		const response = await fetch(
			`${this.config.controlUrl}/api/agent/workloads/${encodeURIComponent(id)}/identity?${query}`,
			{
				headers: {
					authorization: `Bearer ${this.config.nodeToken}`,
					accept: 'application/json',
				},
				...(signal ? { signal } : {}),
			},
		);
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(`workload identity -> ${response.status}${text ? `: ${text}` : ''}`);
		}
		return parseIdentityResponse(await response.json());
	},

	/**
	 * Poll starting cloud-shell containers every 350 ms (up to 20 s) so the control plane hears
	 * `running` (or `failed`) right after Podman brings the container up instead of waiting for
	 * the next 10 s heartbeat tick. Coalesced to one watcher at a time.
	 */
	async watchStartingCloudShells(this: AgentRuntime): Promise<void> {
		if (this.cloudShellWatchRunning) return;
		this.cloudShellWatchRunning = true;
		try {
			const deadline = Date.now() + 20_000;
			while (this.running && Date.now() < deadline) {
				await sleep(350, this.shutdownController.signal);
				if (!this.running) return;
				const desiredShells = (this.desired?.workloads ?? []).filter(
					(w) => Boolean(w.cloudShell) || w.id.startsWith('csh_'),
				);
				if (desiredShells.length === 0) return;
				const before = new Map(this.workloads.currentReports().map((r) => [r.id, r.status]));
				const reports = await this.workloads.refreshReports();
				const after = new Map(reports.map((r) => [r.id, r.status]));
				let transitioned = false;
				let anyPending = false;
				for (const shell of desiredShells) {
					const prev = before.get(shell.id);
					const next = after.get(shell.id);
					if (next !== prev && (next === 'running' || next === 'failed')) transitioned = true;
					if (next !== 'running' && next !== 'failed') anyPending = true;
				}
				if (transitioned) this.wakeHeartbeat();
				if (!anyPending) return;
			}
		} finally {
			this.cloudShellWatchRunning = false;
		}
	},

	/**
	 * The platform registry's pull-through cache (G4): Podman mirrors for docker.io/ghcr.io/quay.io
	 * point at the registry, and root logs in there with this node's token. Re-applied when the
	 * desired mirror changes and once after every agent start (the auth file lives in /run).
	 */
	async applyRegistryMirror(this: AgentRuntime, state: DesiredState): Promise<void> {
		const mirror = state.registryMirror ?? null;
		const key = JSON.stringify(mirror);
		if (key === this.appliedMirror) return;
		try {
			await this.helper.applyRegistryMirror({
				// Removing uses the host last applied, so its login leaves root's auth file too.
				host: mirror?.host ?? this.appliedMirrorHost ?? 'registry.invalid',
				upstreams: mirror?.upstreams ?? [],
				username: `node.${this.config.nodeId}`,
				password: this.config.nodeToken,
			});
			this.appliedMirror = key;
			this.appliedMirrorHost = mirror?.host;
			if (mirror) log('info', `Registry mirror for ${mirror.upstreams.join(', ')} → ${mirror.host}`);
		} catch (error) {
			// Older helpers lack the verb: nothing to undo, pulls go straight upstream.
			log('warn', `Registry mirror not applied: ${errorText(error)}`);
			this.appliedMirror = key;
		}
	},

	/**
	 * Ask the helper to drop images no unit or container references (R3). Every deploy of a new
	 * digest otherwise leaves the old image on disk. Failures are logged once and retried next hour.
	 */
	async maybePruneImages(this: AgentRuntime): Promise<void> {
		if (this.imagePruneRunning || Date.now() - this.lastImagePruneAt < IMAGE_PRUNE_INTERVAL_MS) return;
		this.imagePruneRunning = true;
		this.lastImagePruneAt = Date.now();
		try {
			const result = await this.helper.pruneImages([...new Set((this.desired?.aiStandby ?? []).map((server) => server.image))]);
			this.imagePruneWarned = false;
			if (result.removed > 0)
				log('info', `Image prune removed ${result.removed} image(s), ${Math.round(result.reclaimedBytes / 1048576)} MiB; kept ${result.kept}`);
		} catch (error) {
			if (!this.imagePruneWarned) log('warn', `Image prune failed: ${errorText(error)}`);
			this.imagePruneWarned = true;
		} finally {
			this.imagePruneRunning = false;
		}
	},

	/**
	 * Workload identity (IAM.md I18). The runtime recovers a token during converge; this loop
	 * rotates delivered tokens at 50% of their lifetime without touching desired state or restarting
	 * a unit. `retain` drops workloads that left this node (identity tokens and cached member status).
	 */
	async identityLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(30_000, this.shutdownController.signal);
			if (!this.running || !this.desired) continue;
			if (this.desired !== this.lastIdentityDesired) {
				this.lastIdentityDesired = this.desired;
				const onNode = new Set(this.desired.workloads.map((workload) => workload.id));
				this.identity.retain(onNode);
				// Member status probes cached for workloads that left this node (O287).
				this.memberStatusCache.retain(onNode);
			}
			try {
				await this.identity.refresh(this.workloads.identityWorkloads(), this.shutdownController.signal);
			} catch (error) {
				if (!this.running) break;
				log('warn', `Workload identity refresh failed: ${errorText(error)}`);
			}
		}
	},

	/** Kubernetes manifests (on change) and status samples (once a minute). Idle without machines. */
	async kubernetesLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(15_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			await this.kubernetes.componentTick(state, this.shutdownController.signal);
			if (!state || !state.workloads.some((workload) => workload.kubernetes)) continue;
			// Snapshots run in the background so a long upload never delays status or manifests.
			void this.kubernetes.backupTick(state, this.shutdownController.signal);
			await this.kubernetes.tick(state, this.shutdownController.signal);
		}
	},

	/** A server machine's manifests (they can carry attachment passwords; never cached on disk). */
	async fetchKubernetesManifests(
		this: AgentRuntime,
		machineId: string,
		signal: AbortSignal,
	): Promise<{ generation: string; files: Record<string, string> }> {
		const response = await fetch(
			`${this.config.controlUrl}/api/agent/kubernetes/manifests/${encodeURIComponent(machineId)}`,
			{ headers: { authorization: `Bearer ${this.config.nodeToken}`, accept: 'application/json' }, signal },
		);
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(`kubernetes manifests -> ${response.status}${text ? `: ${text}` : ''}`);
		}
		const body = (await response.json()) as { generation?: unknown; files?: unknown };
		if (typeof body.generation !== 'string' || typeof body.files !== 'object' || body.files === null)
			throw new Error('kubernetes manifests: malformed response');
		const files: Record<string, string> = {};
		for (const [name, content] of Object.entries(body.files as Record<string, unknown>))
			if (typeof content === 'string') files[name] = content;
		return { generation: body.generation, files };
	},
};

export type WorkloadMethods = typeof workloadMethods;
