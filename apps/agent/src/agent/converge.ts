/**
 * One converge pass: releases, mounts, endpoints, overlay, workloads, then the Caddy config.
 * Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import { MEMBER_RPC_DEFAULT_PORT, type DesiredState } from '@yoal/contracts';
import { buildCaddyConfig, isProductionRoute } from '../caddy-config.ts';
import { CaddyError } from '../caddy.ts';
import { splitIngressListen } from '../config.ts';
import { accessLogHosts } from '../edge-request-logs.ts';
import { wantsGateway } from '../endpoints.ts';
import { ingressListeners } from '../ingress.ts';
import { servesReleaseLocally } from '../releases.ts';
import { normalizeHost } from '../verify.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, log } from './util.ts';

export const convergeMethods = {
	async converge(this: AgentRuntime, desired: DesiredState): Promise<void> {
		let state = desired;
		const started = Date.now();
		this.lastReconcileAttemptAt = started;

		// HA-PLAN H19: a node losing the ingress role says goodbye before it stops serving, while
		// the old config (routes, TLS, health) is still in place. A failed converge keeps that old
		// config live and the drain continues, so the node is never offered traffic it cannot serve.
		if (this.ingress && !state.ingress) {
			log('info', `Ingress role removed: draining for ${this.ingress.drainSeconds}s before dropping the edge config`);
			await this.lameDuck.begin('role-removal');
		}

		const specs = new Map(state.releases.map((release) => [release.sha256, release]));
		// Worker-placed routes are proxied over WireGuard; their releases live on the worker. A
		// function on this node has an upstream (its socket) but serves its assets from here.
		const localRoutes = state.routes.filter(servesReleaseLocally);
		for (const release of state.releases) {
			try {
				const downloaded = await this.releases.ensureRelease(release, this.shutdownController.signal);
				if (downloaded) log('info', `Cached release ${release.sha256.slice(0, 12)}`);
			} catch (error) {
				throw new Error(`release ${release.sha256.slice(0, 12)}: ${errorText(error)}`);
			}
		}

		for (const route of localRoutes) {
			if (!(await this.releases.hasRelease(route.release))) {
				const spec = specs.get(route.release);
				if (!spec)
					throw new Error(`route ${route.host} references unknown release ${route.release.slice(0, 12)}`);
				await this.releases.ensureRelease(spec, this.shutdownController.signal);
			}
			// Previews are rooted at their own release; only production goes through the
			// per-project symlink, so promote/rollback is an atomic swap.
			if (isProductionRoute(route, state.contentDomain))
				await this.releases.activate(route.projectId, route.release);
		}

		// Shares and partitions first: a volume on one must be mounted before a workload on it starts.
		await this.convergeShareMounts(state);
		await this.convergeDiskMounts(state);

		// The helper needs the disk registry before it can resolve a disk-backed data dir (D169). A
		// failure is logged; affected workloads then fail closed at start (D76).
		try {
			await this.helper.syncVolumes(state.volumes, this.shutdownController.signal);
		} catch (error) {
			log('error', `Volume registry sync failed: ${errorText(error)}`);
		}

		// Consumer loopback endpoints, provider overlay listeners, public DB proxy, and replica links.
		// When `agentPlane.dataplane` is enabled (HA-PLANES H30), hand these over to the isolated
		// `yoal-dataplane.service` so agent crashes/restarts never drop live connections (I18).
		const wantsGatewayListeners =
			wantsGateway(state.serviceEndpoints, state.readEndpoints ?? []) || (state.gatewayNetworks?.length ?? 0) > 0;
		if (wantsGatewayListeners && !this.endpointGuardReady) {
			try {
				await this.helper.endpointGuard();
				this.endpointGuardReady = true;
			} catch (error) {
				log('warn', `Endpoint guard not applied, gateway listeners stay off: ${errorText(error)}`);
			}
		}
		// D522: from here on `state` carries this node's own gateway addresses instead of network names.
		// A changed report reaches the control plane at once: apps wait for it to use the gateway.
		if (await this.gatewayNetworks.refresh(state.gatewayNetworks ?? [], this.endpointGuardReady)) this.wakeHeartbeat();
		state = this.gatewayNetworks.fill(state);
		// HA-PLANES H31: keep mTLS member RPC listener and direct arbiter transport current whenever
		// install-CA trust material and an overlay address are present.
		const memberTrust = this.nodeCa.material(state.nodeTrust);
		const memberRpcPort = state.agentPlane?.memberRpcPort ?? MEMBER_RPC_DEFAULT_PORT;
		const overlayAddress = state.wireguard?.address ?? null;
		this.memberPeer.update(state.databaseMembers ?? [], memberTrust, memberRpcPort);
		if (memberTrust && overlayAddress) {
			await this.memberRpc.reconfigure(overlayAddress, memberRpcPort, memberTrust).catch((error) => {
				log('warn', `Member mTLS RPC listen failed: ${errorText(error)}`);
			});
			await this.memberArbiter.sync(
				(path, init) => this.control.request(path, init),
				this.config.nodeToken,
				this.shutdownController.signal,
			);
		} else {
			await this.memberRpc.close();
		}
		if (state.agentPlane?.dataplane) {
			await this.syncDataplane(state);
		} else {
			if (this.dataplaneActive) {
				await this.dataplaneSync.disable();
				this.dataplaneActive = false;
			}
			try {
				this.serviceForwarder.converge(state.serviceEndpoints, state.serviceProviders, {
					...(state.readEndpoints ? { readEndpoints: state.readEndpoints } : {}),
					trust: this.nodeCa.material(state.nodeTrust),
					gatewayAllowed: this.endpointGuardReady,
					gateways: this.gatewayNetworks.addresses(),
				});
			} catch (error) {
				log('error', `Service endpoint converge failed: ${errorText(error)}`);
			}
			// Public database listeners after the endpoints they may dial (D241).
			await this.syncPublicDatabases(state.publicDatabases ?? []);
			// Replica link sockets before the replica workloads, whose units mount their directories (C7).
			try {
				await this.replicaLinks.converge(state.databaseReplicaLinks ?? [], { trust: this.nodeCa.material(state.nodeTrust) });
			} catch (error) {
				log('error', `Replica link converge failed: ${errorText(error)}`);
			}
		}

		// The overlay must be up before a workload tries a cross-node service endpoint (C1).
		if (state.wireguard) {
			try {
				await this.helper.wireguardApply(state.wireguard);
			} catch (error) {
				log('error', `WireGuard apply failed: ${errorText(error)}`);
			}
		}

		// Tier 2/3 workloads converge before Caddy loads their upstreams. A helper outage or a
		// broken workload must never take static serving down, so failures are logged inside the
		// runtime and this call is defensive as well.
		try {
			await this.workloads.converge(state, this.shutdownController.signal);
		} catch (error) {
			log('error', `Workload converge failed: ${errorText(error)}`);
		}

		// Shared certificates (H20): pick up a new generation before rendering the manager policy. A
		// failure keeps the last delivery (and the last fingerprint) rather than dropping TLS.
		await this.certificateDelivery.ensureFresh().catch((error: unknown) => {
			log('warn', `Shared certificate activation failed; keeping the last delivery: ${errorText(error)}`);
		});
		const tls = this.config.tls || state.ingress?.tls ? this.tlsOptions(state) : undefined;
		const listen = splitIngressListen(this.config.caddyListen, Boolean(tls));
		const caddyConfig = buildCaddyConfig({
			// An unhealthy identity unit falls back to the control plane's hosted/OIDC routes, so a
			// restart loop cannot take every assigned pool offline (§11.2).
			state:
				state.identity && !this.poolIdentity.isHealthy
					? { ...state, identity: null }
					: state,
			// With TLS enabled Caddy owns :443 and site-config adds the :80 redirect server. An
			// ingress-set node keeps its private listener (a worker's overlay address) and adds the
			// public one, so the routes other ingresses proxy to it still answer (HA-PLAN G5).
			// With TLS on, YOAL_CADDY_LISTEN's secure entries are honoured and its :80 entries become the
			// redirect server (H19 "Listen addresses", W8 lane C).
			listen: state.ingress?.listeners?.length
				? ingressListeners(listen.content, state.ingress.listeners, Boolean(tls))
				: listen.content,
			// An empty list is meaningful with TLS: the operator asked for no :80 listener.
			...(tls ? { httpListen: listen.http } : {}),
			dataDir: this.config.dataDir,
			agentSocket: this.config.agentSocket,
			caddyAdminSocket: this.config.caddyAdminSocket,
			accessLog: this.config.caddyAccessLog,
			// docs/LOGS.md LP6: X-Request-Id on site routes (flag EDGE_REQUEST_LOGS).
			...(this.config.edgeRequestLogs ? { requestIds: true } : {}),
			...(tls ? { tls } : {}),
			// With the flag off the manager is null and the relay list empty: today's per-node ACME.
			...(this.certificateDelivery.manager() ? { certificateManager: this.certificateDelivery.manager() } : {}),
			...(this.certificateDelivery.relays().length > 0 ? { acmeRelays: this.certificateDelivery.relays() } : {}),
			// H19 (W8): health routes, lame duck, PROXY and trusted proxies. `state.ingress` exists only
			// on an INGRESS_SET member, so a single-node install renders none of it.
			...(state.ingress
				? { ingress: state.ingress, ingressHealthDir: this.config.ingressHealthDir }
				: {}),
			...(() => {
				const upstreams = state.ingress?.platformUpstreams?.map((entry) => ({
					dial: entry.upstream,
					priority: entry.priority,
				}));
				const platform = state.ingress?.platform ?? (this.config.platformHost ? {
					host: this.config.platformHost,
					upstream: this.config.platformUpstream,
				} : null);
				if (!platform) return {};
				return {
					platform: {
						...platform,
						...(upstreams && upstreams.length > 0 ? { upstreams, healthUri: '/readyz' } : {}),
					},
				};
			})(),
		});
		const caddyJson = JSON.stringify(caddyConfig);
		if (caddyJson !== this.appliedCaddyJson) {
			const loadStarted = Date.now();
			try {
				await this.caddy.applyFullConfig(caddyConfig, this.shutdownController.signal);
				this.appliedCaddyJson = caddyJson;
				this.edgeStatus.recordLoad({ ok: true, answered: true, version: state.version, durationMs: Date.now() - loadStarted });
			} catch (error) {
				// A status means Caddy answered and refused the config; none means it did not answer.
				this.edgeStatus.recordLoad({
					ok: false,
					answered: error instanceof CaddyError && error.status !== undefined,
					error,
					version: state.version,
					durationMs: Date.now() - loadStarted,
				});
				// The previous config may still be serving, but this agent cannot prove it is current.
				this.caddyOk = false;
				await this.refreshIngressHealth().catch(() => undefined);
				throw error;
			}
		}

		this.caddyOk = true;
		this.appliedState = state;
		this.ingress = state.ingress ?? null;
		this.projectByHost = new Map(
			state.routes.map((route) => [normalizeHost(route.host), route.projectId]),
		);
		this.accessLogHosts = accessLogHosts(state);
		this.convergedVersion = state.version;
		this.actualStateVersion = state.version;
		this.lastReconcileSuccessAt = Date.now();
		log(
			'info',
			`Converged v${state.version}: ${state.routes.length} routes, ${state.releases.length} releases in ${Date.now() - started}ms`,
		);
		await this.refreshIngressHealth().catch((error) => log('warn', `Ingress health update failed: ${errorText(error)}`));
		// The drain finished and the edge config is gone: this node is a worker again.
		if (!this.ingress && this.lameDuck.draining) await this.lameDuck.reset();

		try {
			await this.releases.gc(state);
		} catch (error) {
			log('warn', `Release GC failed: ${errorText(error)}`);
		}
		void this.maybePruneImages();
		void this.applyRegistryMirror(state);

		// Bucket and key changes are desired state too (S4): converge them now instead of waiting
		// for the minute loop. The reconciler never throws and coalesces overlapping rounds.
		void this.storageAdmin.reconcile();

		// Cloud shells (D236) start interactively with a user watching the drawer: wake the
		// heartbeat immediately so the control plane sees `actualStateVersion` without waiting up
		// to 10 s, and watch any starting shell at 350 ms intervals until its container is running.
		const cloudShells = state.workloads.filter((w) => Boolean(w.cloudShell) || w.id.startsWith('csh_'));
		if (cloudShells.length > 0) {
			this.wakeHeartbeat();
			const reports = new Map(this.workloads.currentReports().map((r) => [r.id, r.status]));
			if (cloudShells.some((w) => reports.get(w.id) !== 'running')) {
				void this.watchStartingCloudShells();
			}
		}
	},
};

export type ConvergeMethods = typeof convergeMethods;
