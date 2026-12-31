/**
 * The heartbeat loop, its wake latch and the heartbeat body. Methods of `AgentRuntime`, attached to
 * its prototype in agent-runtime.ts.
 */

import { heartbeatSchema, type Heartbeat, type NodeStatus, type VolumeInventory } from '@yoal/contracts';
import { readControlReport } from '../control-report.ts';
import { readKubernetesComponent } from '../kubernetes.ts';
import { leaseState } from '../run-lease.ts';
import { databaseTlsHeartbeat, workloadHeartbeat } from '../runtime.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { advertisedCapabilities } from './capabilities.ts';
import { errorText, sleep, log } from './util.ts';

const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_WAKE_FLOOR_MS = 1_000;

/** Mounts change rarely; heartbeat every 10 s but re-read the helper's inventory once a minute. */
const VOLUME_INVENTORY_INTERVAL_MS = 60_000;

export const heartbeatMethods = {
	/** Interrupt `heartbeatLoop()`'s 10 s sleep so fresh state reaches the control plane immediately. */
	wakeHeartbeat(this: AgentRuntime): void {
		if (this.heartbeatSleeping) this.heartbeatWake.notify();
		else this.heartbeatWakePending = true;
	},

	async heartbeatLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			if (this.offlineDrill.active(Date.now())) {
				await sleep(1_000, this.shutdownController.signal);
				continue;
			}
			let ok = false;
			try {
				ok = await this.sendHeartbeat('online');
			} catch (error) {
				if (!this.running) break;
				this.heartbeatFailures += 1;
				this.heartbeatWasFailing = true;
				log('warn', `Heartbeat failed: ${errorText(error)}`);
			}
			if (!this.running) break;

			if (ok) {
				if (this.heartbeatWasFailing) log('info', 'Heartbeat restored');
				this.heartbeatWasFailing = false;
				this.heartbeatBackoff.reset();
				// A wake during the beat just sent (a promotion finished mid-flight) sends the next
				// one at once rather than after the full interval.
				if (this.heartbeatWakePending) {
					this.heartbeatWakePending = false;
					// At most one extra beat a second, however often something wakes it.
					await sleep(HEARTBEAT_WAKE_FLOOR_MS, this.shutdownController.signal);
					continue;
				}
				this.heartbeatWake.clear();
				this.heartbeatSleeping = true;
				try {
					await this.heartbeatWake.waitFor(HEARTBEAT_INTERVAL_MS, this.shutdownController.signal);
				} finally {
					this.heartbeatSleeping = false;
				}
			} else {
				await sleep(this.heartbeatBackoff.next(), this.shutdownController.signal);
			}
		}
	},

	async sendHeartbeat(this: AgentRuntime, requestedStatus: NodeStatus): Promise<boolean> {
		await this.checkCaddy();
		// Retries a firewall apply that failed and refreshes certificates; cheap when nothing is due.
		if (this.desired) await this.syncPublicDatabases(this.desired.publicDatabases ?? []);
		const publicDatabases = this.publicDb.size > 0 || this.publicDbReported ? this.publicDb.status() : null;
		const publicDatabaseEvents = this.publicDb.drainEvents();
		const stats = await this.stats.collect();
		const hardware = await this.hardware.collect();
		const nodeCertificate = this.nodeCertificate.ensure();
		// Only while desired state carries `nodeTrust` (flag on, capability advertised).
		const nodeCsr = this.nodeCa.request(this.desired?.nodeTrust);
		if (this.desired?.wireguard && Date.now() - this.wireguardStatusAt > 30_000) {
			try {
				this.wireguardStatus = await this.helper.wireguardStatus();
				this.wireguardStatusAt = Date.now();
			} catch {
				// A helper that predates the overlay simply reports no peer health.
			}
		}
		if (this.desired?.wireguard && this.desired.wireguard.mode !== 'external' && !this.wireguardPublicKey) {
			try {
				// Idempotent: returns the existing key's public half, or creates the pair.
				this.wireguardPublicKey = (await this.helper.wireguardKeygen()).publicKey;
			} catch (error) {
				log('warn', `Could not read the WireGuard public key: ${errorText(error)}`);
			}
		}
		// Cached; refreshed in the background at most every ~6 h (cert-expiry alert, DESIGN §8), and
		// sooner for a custom domain that just arrived (its report moves the domain to `active`).
		const certs = this.certs?.current() ?? [];
		if (certs.length > 0) stats.certs = certs.map(({ host, notAfter }) => ({ host, notAfter }));
		// The edge report (D442): certificates with their issuer, the shared-certificate fetch, and a
		// background read of Caddy's groups at most every 5 minutes.
		this.edgeStatus.setCertificates(certs);
		this.edgeStatus.setCertificateFetch(this.certificateDelivery.lastFetch());
		this.edgeStatus.refreshGroups();
		const edge = this.edgeStatus.report();
		// Actual unit state, so restart loops and OOM kills show up in the fleet view.
		const reports = await this.workloads.refreshReports();
		const storage = await this.storage.status();
		// Purged data dirs (D59, S8); cleared only once the control plane accepts this heartbeat.
		const purgedDatabases = this.workloads.pendingPurgedDatabases();
		const purgedStorage = this.workloads.pendingPurgedStorage();
		const purgedBrokers = this.workloads.pendingPurgedBrokers();
		const purgedAiServers = this.workloads.pendingPurgedAiServers();
		const aiModelCache = await this.workloads.aiCache.listEntries().catch(() => []);
		const purgedKubernetes = this.workloads.pendingPurgedKubernetes();
		const purgedCloudShells = this.workloads.pendingPurgedCloudShells();
		const kubernetesComponent = readKubernetesComponent();
		const kubernetesStatus = this.kubernetes.pending();
		const kubernetesComponentResult = this.kubernetes.pendingComponentResult();
		const kubernetesBackupResults = this.kubernetes.pendingBackupResults();
		const appVolumeReport = this.appVolumes.pending();
		const shareMountReport = this.shareMounts.report();
		const diskMountReport = this.diskMounts.report();
		const volumeProfileResults = this.volumeProfiles.results();
		const poolStatus = this.pools.statuses(this.desired);
		const poolBenchResults = this.pools.benchResults();
		const nodeEnvReport = await this.nodeEnv.report().catch(() => undefined);
		const linkSamples = this.linkTests.links();
		const linkTestResults = this.linkTests.results();
		const volumeInventory = await this.volumeInventoryForHeartbeat();
		const backupResults = this.databaseBackups.pendingResults();
		const pitrResults = this.databasePitr.pendingResults();
		const rotationResults = this.databaseRotations.pendingResults();
		const credentialResults = this.databaseCredentials.pendingResults();
		const studioPrincipalResults = this.studioPrincipals.pendingResults();
		const poolerRestarted = this.databasePoolerRestarts.pending();
		const databaseReplication = this.databaseReplication.reports();
		const promotionResults = this.databaseReplication.pendingPromotionResults();
		const durabilityReports = this.desired ? await this.databaseDurability.memberReports(this.desired) : [];
		// The W11 member machine is the authority for role/generation once it has run; the W10
		// durability probes fill the first heartbeat before its first pass.
		const memberReports = [
			...new Map([...durabilityReports, ...this.databaseMember.reports()].map((report) => [report.databaseId, report])).values(),
		];
		const memberEvents = this.databaseMember.pendingEvents();
		const syncResults = this.databaseDurability.pendingSyncResults();
		const switchoverResults = this.databaseDurability.pendingSwitchoverResults();
		const rewindResults = this.databaseReplication.pendingRewindResults();
		const nodeUpdateResult = this.nodeUpdate.pendingResult();
		const controlRollbackResult = this.controlRollback.pendingResult();
		const databaseTls = databaseTlsHeartbeat(reports);
		// Release commands this node ran or refused; re-sent until the control plane drops the task.
		const releaseCommandResults = this.releaseCommands.pendingResults(this.desired);
		// Bucket deletions and config convergence are reported once, capped by the heartbeat schema.
		const storageBucketDeletions = this.storageAdmin.pendingBucketDeletions().slice(0, 500);
		const storageBucketConfigs = this.storageAdmin.pendingBucketConfigs().slice(0, 500);
		// Root keys proved or refused (staged rotation, §5) and replication progress (§12).
		const storageRootKeys = this.storageAdmin.pendingRootKeyReports().slice(0, 200);
		const storageReplication = this.storageReplicator.pendingReports();
		// A storage move happens outside the agent's sandbox (D48); ask for it while it is due.
		await this.storage
			.reconcile(this.desired?.storage, storage)
			.then((requested) => {
				if (requested) log('info', 'Requested a storage move from yoal-storage.service');
			})
			.catch((error: unknown) => log('warn', `Could not request a storage move: ${errorText(error)}`));
		// The endpoint is Caddy's answer from the state file; refresh if the 5 s loop hasn't just done so (H6).
		if (Date.now() - this.lastIngressHealthAt >= 2_500) {
			await this.refreshIngressHealth().catch((error) => log('warn', `Ingress health update failed: ${errorText(error)}`));
		}
		const controlReport = this.controlReadyzUrl ? await readControlReport(this.controlReadyzUrl) : null;
		// Probe `yoal-dataplane.service` on every heartbeat so the control plane's `agent-dataplane`
		// and `agent-cache` doctor checks see live process & cache telemetry (HA-PLANES H30/H32).
		const dataplaneStatus =
			this.dataplaneActive || this.desired?.agentPlane?.dataplane
				? await this.dataplaneSync.probeStatus()
				: null;
		const agentPlane = {
			dataplaneActive: Boolean(dataplaneStatus?.ok),
			dataplaneVersion: dataplaneStatus?.version ?? null,
			dataplanePid: dataplaneStatus?.pid ?? null,
			dataplaneReloadedAt: dataplaneStatus?.reloadedAt ?? null,
			cachedStateVersion: this.desired?.version ?? null,
			watchdogEnabled: this.watchdog.enabled || Boolean(dataplaneStatus?.watchdogEnabled),
			memberRpcPort: this.memberRpc.listening ? this.memberRpc.port : null,
			endpointsActive: dataplaneStatus?.endpointsActive ?? 0,
			...(dataplaneStatus?.discoveredPrimaries.length
				? { discoveredPrimaries: dataplaneStatus.discoveredPrimaries }
				: {}),
		};
		// D522: absent until the first look, so an agent restart never moves a running app.
		const gatewayNetworks = this.gatewayNetworks.report();
		// A network that could not be served is tried again even when desired state stays the same.
		if (this.gatewayNetworks.retryDue()) this.convergedVersion = null;
		const body: Heartbeat = {
			nodeId: this.config.nodeId,
			agentVersion: this.config.agentVersion,
			actualStateVersion: this.actualStateVersion,
			status: requestedStatus === 'draining' ? 'draining' : this.caddyOk ? 'online' : 'offline',
			caddyOk: this.caddyOk,
			capabilities: advertisedCapabilities(undefined, undefined, this.nodeCa.available(), this.databaseMember.selfFencing),
			// The same value on every ingress when distribution is healthy (HA-PLAN H20, W7). Null
			// with the flag off, where Caddy issues per node.
			certificateFingerprint: this.certificateDelivery.fingerprint(),
			stats,
			agentPlane,
			...(gatewayNetworks ? { gatewayNetworks } : {}),
			...(edge ? { edge } : {}),
			...(this.latestIngressHealth ? { ingressHealth: this.latestIngressHealth } : {}),
			// A control node reports its own lease view so `/api/v1/ha/status` can show standbys
			// instead of only the primary's row (W9-SPEC §4.6).
			...(controlReport ? { control: controlReport } : {}),
			...(hardware ? { hardware } : {}),
			...(nodeCertificate ? { nodeCertificate } : {}),
			...(nodeCsr ? { nodeCsr } : {}),
			...(this.desired?.wireguard && this.wireguardStatus ? { wireguard: this.wireguardStatus } : {}),
			...(this.desired?.wireguard && this.wireguardPublicKey ? { wireguardPublicKey: this.wireguardPublicKey } : {}),
			releases: this.releases.listReleases(),
			...(storage ? { storage } : {}),
			...(reports.length > 0 ? { workloads: workloadHeartbeat(reports) } : {}),
			...(backupResults.length > 0 ? { databaseBackupResults: backupResults } : {}),
			...(pitrResults.length > 0 ? { databasePitrResults: pitrResults } : {}),
			...(rotationResults.length > 0 ? { databaseRotationResults: rotationResults } : {}),
			...(credentialResults.length > 0 ? { databaseCredentialResults: credentialResults } : {}),
			...(studioPrincipalResults.length > 0 ? { databaseStudioPrincipalResults: studioPrincipalResults } : {}),
			...(poolerRestarted.length > 0 ? { databasePoolerRestarted: poolerRestarted } : {}),
			...(databaseReplication.length > 0 ? { databaseReplication } : {}),
			...(promotionResults.length > 0 ? { databaseReplicaPromotionResults: promotionResults } : {}),
			...(memberReports.length > 0 ? { databaseMembers: memberReports } : {}),
			...(memberEvents.length > 0 ? { databaseMemberEvents: memberEvents } : {}),
			...(syncResults.length > 0 ? { databaseSyncResults: syncResults } : {}),
			...(switchoverResults.length > 0 ? { databaseSwitchoverResults: switchoverResults } : {}),
			...(rewindResults.length > 0 ? { databaseReplicaRewindResults: rewindResults } : {}),
			...(nodeUpdateResult ? { nodeUpdateResult } : {}),
			...(controlRollbackResult ? { controlRollbackResult } : {}),
			...(releaseCommandResults.length > 0 ? { releaseCommandResults } : {}),
			...(databaseTls.length > 0 ? { databaseTls } : {}),
			...(purgedDatabases.length > 0 ? { purgedDatabases } : {}),
			...(purgedStorage.length > 0 ? { purgedStorage } : {}),
			...(purgedBrokers.length > 0 ? { purgedBrokers } : {}),
			...(purgedAiServers.length > 0 ? { purgedAiServers } : {}),
			...(aiModelCache.length > 0 ? { aiModelCache } : {}),
			...(purgedKubernetes.length > 0 ? { purgedKubernetes } : {}),
			...(purgedCloudShells.length > 0 ? { purgedCloudShells } : {}),
			...(kubernetesComponent ? { kubernetes: kubernetesComponent } : {}),
			...(kubernetesStatus.length > 0 ? { kubernetesStatus } : {}),
			...(kubernetesComponentResult ? { kubernetesComponentResult } : {}),
			...(kubernetesBackupResults.length > 0 ? { kubernetesBackupResults } : {}),
			...(appVolumeReport.purged.length > 0 ? { purgedAppVolumes: appVolumeReport.purged } : {}),
			...(appVolumeReport.usage.length > 0 ? { appVolumeUsage: appVolumeReport.usage } : {}),
			...(appVolumeReport.results.length > 0 ? { appVolumeTaskResults: appVolumeReport.results } : {}),
			...(storageBucketDeletions.length > 0 ? { storageBucketDeletions } : {}),
			...(storageBucketConfigs.length > 0 ? { storageBucketConfigs } : {}),
			...(storageRootKeys.length > 0 ? { storageRootKeys } : {}),
			...(storageReplication.length > 0 ? { storageReplication } : {}),
			...(volumeInventory ? { volumes: volumeInventory } : {}),
			...(shareMountReport.shareMounts.length > 0 ? { shareMounts: shareMountReport.shareMounts } : {}),
			...(shareMountReport.unmountedShares.length > 0 ? { unmountedShares: shareMountReport.unmountedShares } : {}),
			...(diskMountReport.diskMounts.length > 0 ? { diskMounts: diskMountReport.diskMounts } : {}),
			...(diskMountReport.unmountedDisks.length > 0 ? { unmountedDisks: diskMountReport.unmountedDisks } : {}),
			...(volumeProfileResults.length > 0 ? { volumeProfileResults } : {}),
			...(poolStatus ? { poolStatus } : {}),
			...(poolBenchResults.length > 0 ? { poolBenchResults } : {}),
			...(nodeEnvReport ? { nodeEnv: nodeEnvReport } : {}),
			...(linkSamples.length > 0 ? { links: linkSamples } : {}),
			...(linkTestResults.length > 0 ? { linkTestResults } : {}),
			...(this.mail.isActive ? { mailStatus: this.mail.status() } : {}),
			...(this.poolIdentity.isActive ? { identityStatus: this.poolIdentity.status() } : {}),
			...(publicDatabases ? { publicDatabases } : {}),
			...(publicDatabaseEvents.length > 0 ? { publicDatabaseEvents } : {}),
		};

		const parsed = heartbeatSchema.safeParse(body);
		if (!parsed.success) throw new Error(`heartbeat failed validation: ${parsed.error.message}`);

		const response = await this.control.request('/api/agent/heartbeat', {
			method: 'POST',
			signal: AbortSignal.any([
				this.shutdownController.signal,
				AbortSignal.timeout(HEARTBEAT_INTERVAL_MS * 2),
			]),
			headers: {
				authorization: `Bearer ${this.config.nodeToken}`,
				'content-type': 'application/json',
				// This host's clock at send time, for the control plane's `clocks` check (HA Wave 5).
				'x-yoal-agent-time': String(Date.now()),
			},
			body: JSON.stringify(parsed.data),
		});
		if (!response.ok) {
			const text = await response.text().catch(() => '');
			throw new Error(`heartbeat -> ${response.status}${text ? `: ${text}` : ''}`);
		}
		// The control plane answered: every run lease on this node is good for another TTL.
		await this.runLease.touch(leaseState(this.desired, this.runLease).leased.length > 0);
		this.databaseBackups.acknowledge(backupResults.map((result) => result.taskId));
		this.databasePitr.acknowledge(pitrResults.map((result) => result.taskId));
		this.databaseRotations.acknowledge(rotationResults.map((result) => result.taskId));
		this.databaseCredentials.acknowledge(credentialResults.map((result) => result.taskId));
		this.studioPrincipals.acknowledge(studioPrincipalResults);
		this.databasePoolerRestarts.acknowledge(poolerRestarted);
		this.databaseReplication.acknowledgePromotions(promotionResults);
		this.databaseReplication.acknowledgeRewinds(rewindResults.map((result) => result.replicaId));
		this.databaseMember.acknowledgeEvents(memberEvents.length);
		await this.nodeUpdate.acknowledge(nodeUpdateResult);
		await this.controlRollback.acknowledge(controlRollbackResult);
		// The control plane accepted a heartbeat from this binary: stand the rollback guard down.
		await this.nodeUpdate.confirmHealthy(this.shutdownController.signal);
		this.workloads.acknowledgePurgedDatabases(purgedDatabases);
		this.workloads.acknowledgePurgedStorage(purgedStorage);
		this.workloads.acknowledgePurgedBrokers(purgedBrokers);
		this.workloads.acknowledgePurgedAiServers(purgedAiServers);
		this.workloads.acknowledgePurgedKubernetes(purgedKubernetes);
		this.workloads.acknowledgePurgedCloudShells(purgedCloudShells);
		this.kubernetes.acknowledge(kubernetesStatus);
		this.kubernetes.acknowledgeComponentResult(kubernetesComponentResult);
		this.kubernetes.acknowledgeBackupResults(kubernetesBackupResults);
		this.appVolumes.acknowledge(appVolumeReport);
		this.shareMounts.acknowledgeUnmounted(shareMountReport.unmountedShares);
		this.diskMounts.acknowledgeUnmounted(diskMountReport.unmountedDisks);
		this.volumeProfiles.acknowledge(volumeProfileResults);
		this.pools.acknowledgeBench(poolBenchResults);
		this.linkTests.acknowledge(linkTestResults);
		this.storageAdmin.acknowledgeBucketDeletions(storageBucketDeletions);
		this.storageAdmin.acknowledgeBucketConfigs(storageBucketConfigs);
		this.storageAdmin.acknowledgeRootKeyReports(storageRootKeys);
		this.storageReplicator.acknowledgeReports(storageReplication);
		return true;
	},

	/** Cached mount/device inventory (D72, D80); a failure keeps the last report and retries later. */
	async volumeInventoryForHeartbeat(this: AgentRuntime): Promise<VolumeInventory | null> {
		if (this.volumeInventory && Date.now() - this.volumeInventoryAt < VOLUME_INVENTORY_INTERVAL_MS)
			return this.volumeInventory;
		try {
			this.volumeInventory = await this.helper.volumes(this.shutdownController.signal);
		} catch (error) {
			log('warn', `Volume inventory failed: ${errorText(error)}`);
		} finally {
			// Throttle retries too: the helper may be down, and the next heartbeat is 10 s away.
			this.volumeInventoryAt = Date.now();
		}
		return this.volumeInventory;
	},
};

export type HeartbeatMethods = typeof heartbeatMethods;
