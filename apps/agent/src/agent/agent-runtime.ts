import { join } from 'node:path';
import {
	ingressHealthWords,
	type DesiredState,
	type IngressActivation,
	type IngressDesired,
	type IngressHealth,
	type PublicDatabaseListener,
	type VolumeInventory,
	type WireguardStatus,
	type WorkloadDesired,
	SEVERITY_NUMBER,
} from '@yoal/contracts';
import { AiGatewayConfigSync } from '../ai-gateway-sync.ts';
import type { AnalyticsSink } from '../analytics-sink.ts';
import { AppVolumeRunner } from '../app-volumes.ts';
import { DynamicMemberLeaseArbiter } from '../arbiter-transport.ts';
import { BrokerStatsSampler } from '../broker-stats.ts';
import { BUILD_VERSION } from '../build-version.ts';
import { CaddyAdmin } from '../caddy.ts';
import { CertificateDelivery } from '../certificates.ts';
import { CertProbe, certProbeTargets, tlsCertReader } from '../certs.ts';
import type { AgentConfig } from '../config.ts';
import { ConsoleFront } from '../console-front.ts';
import { ControlEndpoints } from '../control-endpoints.ts';
import { ControlRollbackRunner } from '../control-rollback.ts';
import { DatabaseBackupRunner } from '../database-backups.ts';
import { DatabaseCredentialRunner } from '../database-credentials.ts';
import { DatabaseDurabilityRunner } from '../database-durability.ts';
import { DatabaseMemberRunner, memberOperations } from '../database-member.ts';
import { DatabasePitrRunner } from '../database-pitr.ts';
import { DatabasePoolerRestartRunner } from '../database-pooler-restarts.ts';
import { DatabaseReplicationRunner } from '../database-replication.ts';
import { DatabaseRotationRunner } from '../database-rotations.ts';
import { DatabaseStatsSampler } from '../database-stats.ts';
import { DataplaneSync } from '../dataplane-sync.ts';
import { DiskMountRunner } from '../disk-mounts.ts';
import { EdgeRequestLogs } from '../edge-request-logs.ts';
import { EdgeStatusTracker } from '../edge-status.ts';
import { ServiceForwarder } from '../endpoints.ts';
import { EventPublisher } from '../event-publisher.ts';
import { FunctionQueueConsumers } from '../function-queues.ts';
import { GatewayNetworks } from '../gateway-networks.ts';
import { FunctionScheduler } from '../function-scheduler.ts';
import { HardwareCollector } from '../hardware.ts';
import { HelperClient } from '../helper-client.ts';
import { IdentityBridge } from '../identity-bridge.ts';
import { IngressSecretsStore } from '../ingress.ts';
import { JobRunner, ReleaseCommandRunner } from '../jobs.ts';
import { KubernetesSync } from '../kubernetes.ts';
import { LameDuck } from '../lame-duck.ts';
import { LinkTestRunner } from '../link-tests.ts';
import { WorkloadLogDrain } from '../log-drain.ts';
import { NodeLogBatcher, postNodeLogBatch } from '../log-records.ts';
import { MailBridge } from '../mail-bridge.ts';
import { MemberRpcServer, MtlsMemberPeerTransport } from '../member-rpc.ts';
import { MemberStatusCache } from '../member-status-cache.ts';
import { NodeCaIdentity } from '../node-ca.ts';
import { NodeCertificateManager } from '../node-cert.ts';
import { NodeEnvRunner } from '../node-env.ts';
import { NodeTaskRunner } from '../node-tasks.ts';
import { NodeUpdateRunner } from '../node-update.ts';
import { OfflineDrill } from '../offline-drill.ts';
import { OtlpLogsReceiver, otlpWorkloadEnv } from '../otlp-logs.ts';
import { PlatformLogDrain } from '../platform-log-drain.ts';
import { PoolRunner } from '../pools.ts';
import { PublicDatabaseProxy, type PublicDbCertificate } from '../public-db.ts';
import { ReleaseManager } from '../releases.ts';
import { ReplicaLinkForwarder } from '../replica-links.ts';
import { RunLeaseClock } from '../run-lease.ts';
import { WorkloadRuntime } from '../runtime.ts';
import { ShareMountRunner } from '../share-mounts.ts';
import { DesiredStateStore } from '../state.ts';
import { StatsCollector } from '../stats.ts';
import { StorageReconciler } from '../storage-admin.ts';
import { StorageReplicator } from '../storage-replicator.ts';
import { StorageStatsSampler } from '../storage-stats.ts';
import { StorageRequester } from '../storage.ts';
import type { StudioFront } from '../studio/front.ts';
import { StudioPrincipalRunner } from '../studio/principal.ts';
import { TelemetryClient } from '../telemetry.ts';
import { UptimeProbeRunner } from '../uptime-probes.ts';
import { UsedTokenCache } from '../verify.ts';
import { VolumeProfileRunner } from '../volume-profiles.ts';
import { WakeLatch } from '../wake-latch.ts';
import { WorkloadIdentityBroker } from '../workload-identity.ts';
import { AccessDecisionCache } from '../yoal-access.ts';
import { convergeMethods, type ConvergeMethods } from './converge.ts';
import { dataPathMethods, type DataPathMethods } from './data-path.ts';
import { databaseMethods, type DatabaseMethods } from './databases.ts';
import { desiredStateMethods, type DesiredStateMethods } from './desired-state.ts';
import { edgeMethods, type EdgeMethods } from './edge.ts';
import { heartbeatMethods, type HeartbeatMethods } from './heartbeat.ts';
import { lifecycleMethods, type LifecycleMethods } from './lifecycle.ts';
import { metricsMethods, type MetricsMethods } from './metrics.ts';
import { nodeOpsMethods, type NodeOpsMethods } from './node-ops.ts';
import { storageMethods, type StorageMethods } from './storage-loops.ts';
import { telemetryMethods, type TelemetryMethods } from './telemetry-loops.ts';
import { Backoff, log, readBootId } from './util.ts';
import { workloadMethods, type WorkloadMethods } from './workloads.ts';

/** Member events the control plane is waiting on; each wakes the heartbeat (HA-FAST H37). */
const MEMBER_WAKE_EVENTS: ReadonlySet<string> = new Set(['promoted', 'fenced', 'fence-failed', 'promotion-failed']);

/**
 * The node agent process: every runner, cache and loop the agent owns, and the state they share.
 * The fields below are that shared state. The methods live in the files next to this one, one
 * file per concern, as plain objects whose functions take `this: AgentRuntime`; they are copied
 * onto the prototype at the bottom of this file, so `this.heartbeatLoop()` works as before.
 */
// Declaration merging adds the method types; Object.assign below adds the methods.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export interface AgentRuntime
	extends LifecycleMethods,
		DesiredStateMethods,
		ConvergeMethods,
		WorkloadMethods,
		EdgeMethods,
		HeartbeatMethods,
		DataPathMethods,
		DatabaseMethods,
		StorageMethods,
		NodeOpsMethods,
		TelemetryMethods,
		MetricsMethods {}

// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class AgentRuntime {
	readonly config: AgentConfig;
	readonly store: DesiredStateStore;
	/** The control address list and persisted epoch (W9). Rotates on silence or a non-primary. */
	readonly control: ControlEndpoints;
	/** This host's local control-plane `/readyz` for the heartbeat, or null when not co-located. */
	readonly controlReadyzUrl: string | null;
	readonly releases: ReleaseManager;
	readonly caddy: CaddyAdmin;
	readonly stats: StatsCollector;
	readonly hardware: HardwareCollector;
	readonly serviceForwarder: ServiceForwarder;
	/** Isolated `yoal-dataplane.service` synchroniser (HA-PLANES H30). */
	readonly dataplaneSync: DataplaneSync;
	dataplaneActive = false;
	watchdog: { enabled: boolean; stop(): void } = { enabled: false, stop: () => undefined };
	readonly nodeCertificate: NodeCertificateManager;
	/** The install-CA key, CSR and leaf (HA-PLAN H24 "Trust"); idle until desired state has `nodeTrust`. */
	readonly nodeCa: NodeCaIdentity;
	/** Set once the helper's endpoint guard is in place; gateway listeners wait for it. */
	endpointGuardReady = false;
	/** Container networks the endpoint gateway serves here (D522). */
	readonly gatewayNetworks: GatewayNetworks;
	/** Public database listeners on this ingress (D241). */
	readonly publicDb = new PublicDatabaseProxy({ log: (level, message) => log(level, message) });
	/** The rule set the helper last applied for them; listeners bind only while it matches. */
	publicDbFirewallKey: string | null = null;
	publicDbHelperOutdated = false;
	publicDbCertificates = new Map<string, PublicDbCertificate>();
	publicDbCertNames = '';
	publicDbCertsAt = 0;
	/** Memoised rule/name summary for the last `desired.publicDatabases` reference seen. */
	publicDbMemo: {
		listeners: readonly PublicDatabaseListener[];
		rules: Array<{ port: number; allow: string[] }>;
		key: string;
		names: string[];
		namesKey: string;
	} | null = null;
	/** Set once this process served a listener, so the heartbeat keeps reporting an emptied set. */
	publicDbReported = false;
	wireguardStatus: WireguardStatus | null = null;
	/** The helper's WireGuard public key, once fetched; the private key never leaves the helper. */
	wireguardPublicKey: string | null = null;
	wireguardStatusAt = 0;
	readonly certs: CertProbe | null;
	/** Shared certificates delivered by the control plane (HA-PLAN H20); empty with the flag off. */
	readonly certificateDelivery: CertificateDelivery;
	/** Caddy validate/reload, its groups and the served certificates, for the heartbeat (D442). */
	readonly edgeStatus = new EdgeStatusTracker();
	readonly helper: HelperClient;
	/** Email (docs/EMAIL.md): runs and feeds yoal-mail when this node is the mail node. */
	readonly mail: MailBridge;
	/** User pools (IAM.md §11.2): runs yoal-identity when this node is the identity node. */
	readonly poolIdentity: IdentityBridge;
	/** AI gateway (docs/AI.md §7.1): writes its state file and runs yoal-ai-gateway on ingress nodes. */
	readonly aiGatewaySync: AiGatewayConfigSync;
	readonly workloads: WorkloadRuntime;
	/** Workload JWT delivery and the loopback metadata endpoint (IAM.md I18). */
	readonly identity: WorkloadIdentityBroker;
	readonly logDrain: WorkloadLogDrain;
	readonly platformLogDrain: PlatformLogDrain;
	readonly storage: StorageRequester;
	readonly databaseStats: DatabaseStatsSampler;
	readonly databaseBackups: DatabaseBackupRunner;
	/** App-volume usage, purges, snapshots and restores (docs/VOLUMES.md). */
	readonly appVolumes: AppVolumeRunner;
	/** Network share mounts under /mnt/yoal-shares (docs/STORAGE.md §3, D143). */
	readonly shareMounts: ShareMountRunner;
	readonly diskMounts: DiskMountRunner;
	/** Disk benchmarks (docs/STORAGE.md §5.1). */
	readonly volumeProfiles: VolumeProfileRunner;
	readonly pools: PoolRunner;
	/** The dashboard's agent.env settings (System → Environment → Values → Nodes). */
	readonly nodeEnv: NodeEnvRunner;
	readonly linkTests: LinkTestRunner;
	readonly runLease: RunLeaseClock;
	/** The leased workloads this node was last holding back, so a change triggers one converge. */
	fencedKey = '';
	readonly databasePitr: DatabasePitrRunner;
	readonly databaseRotations: DatabaseRotationRunner;
	readonly databaseCredentials: DatabaseCredentialRunner;
	readonly studioPrincipals: StudioPrincipalRunner;
	readonly nodeUpdate: NodeUpdateRunner;
	/** The dashboard's platform rollback on a control-plane host (D450). */
	readonly controlRollback: ControlRollbackRunner;
	readonly databasePoolerRestarts: DatabasePoolerRestartRunner;
	/** Primary-side configure/sample and replica promotion (C7). */
	readonly databaseReplication: DatabaseReplicationRunner;
	readonly memberStatusCache: MemberStatusCache;
	/** W10: sync set, switchover drain/resume, rewind and member probes. */
	readonly databaseDurability: DatabaseDurabilityRunner;
	/**
	 * W11: the database member machine backed by the direct S3 arbiter transport and mTLS member
	 * RPC peer channel (HA-PLANES H31). Stays report-only until both arbiter credentials and
	 * install-CA mTLS trust material are ready.
	 */
	readonly memberPeer: MtlsMemberPeerTransport;
	readonly memberArbiter: DynamicMemberLeaseArbiter;
	readonly memberRpc: MemberRpcServer;
	readonly databaseMember: DatabaseMemberRunner;
	/** Unix sockets the replica containers stream through (C7). */
	readonly replicaLinks: ReplicaLinkForwarder;
	readonly storageAdmin: StorageReconciler;
	readonly storageStats: StorageStatsSampler;
	readonly storageReplicator: StorageReplicator;
	readonly brokerStats: BrokerStatsSampler;
	/** Manifest sync and status samples for Kubernetes machines (docs/KUBERNETES.md). */
	readonly kubernetes: KubernetesSync;
	readonly functions: FunctionScheduler;
	readonly functionQueues: FunctionQueueConsumers;
	readonly eventPublisher: EventPublisher;
	readonly nodeTasks: NodeTaskRunner;
	/** Uptime checks placed on this node (docs/ALERTS.md §9, D424). */
	readonly uptimeProbes: UptimeProbeRunner;
	/** App cron jobs and one-off commands (plan 09). */
	readonly jobs: JobRunner;
	/** Release commands from desired state, at most once each (HA-PLAN H25, I16). */
	readonly releaseCommands: ReleaseCommandRunner;

	desired: DesiredState | null = null;
	desiredEtag: string | null = null;
	/** Whether this process has pulled a full desired state yet; see `desiredStateRequest`. */
	desiredPulledThisRun = false;
	convergedVersion: number | null = null;
	/** The last config body applied, so a certificate delivery does not trigger a needless reload. */
	appliedCaddyJson: string | null = null;
	actualStateVersion = 0;
	/** Notified to wake `heartbeatLoop()` early when a cloud shell or workload converges/boots. */
	readonly heartbeatWake = new WakeLatch();
	heartbeatSleeping = false;
	/** A wake that arrived while a heartbeat was in flight; the next sleep is skipped (HA-FAST H37). */
	heartbeatWakePending = false;
	readonly replicationWake = new WakeLatch();
	lastIdentityDesired: DesiredState | null = null;
	cloudShellWatchRunning = false;
	projectByHost = new Map<string, string>();
	/**
	 * docs/LOGS.md LP6: hosts whose access lines may become log records (routes and their verified
	 * custom domains), with the route's 2xx/3xx sample rate when desired state sets one.
	 */
	accessLogHosts = new Map<string, number | undefined>();
	/** Edge access records and OTLP logs waiting for `POST /api/agent/log-records` (LP6, LP7). */
	readonly logRecords: NodeLogBatcher;
	edgeRequestLogs: EdgeRequestLogs | null = null;
	otlpLogs: OtlpLogsReceiver | null = null;
	/** `<dataDir>/logs.key`, loaded on first use; null when it cannot be read or written. */
	logsSecretValue: Buffer | null | undefined = undefined;
	readonly usedTokens: UsedTokenCache;
	/** Shared ingress secrets fetched through the node-authenticated activation endpoint (G8). */
	readonly ingressSecretsStore: IngressSecretsStore;
	ingressSecrets: IngressActivation | null = null;
	ingressSecretsAt = 0;
	ingressSecretsWarned = false;
	/** Brief cache of verified Yoal Access decisions (IAM.md §11.1, S6). */
	readonly accessCache: AccessDecisionCache;

	caddyOk = false;
	/** HA-PLAN H19: the settings Caddy renders while this node is an ingress; null as a worker. */
	ingress: IngressDesired | null = null;
	/** The last config this agent applied, so releases and versions are judged against what serves. */
	appliedState: DesiredState | null = null;
	/** The word Caddy currently reads from the health state directory. */
	healthWord: string | null = null;
	healthWordWritten = false;
	latestIngressHealth: IngressHealth | null = null;
	/** Epoch ms of the last ingress-health computation and full disk release stat (H6). */
	lastIngressHealthAt = 0;
	lastReleaseStatAt = 0;
	/** Cached fingerprint of the certificate this node serves (a TLS handshake is not free). */
	fingerprintRead: { value: string | null; at: number } | null = null;
	readonly lameDuck: LameDuck;
	/** A node offline drill (D235): while active, this agent is dark to the control plane. */
	readonly offlineDrill = new OfflineDrill();
	stopping = false;
	running = true;
	server: ReturnType<typeof Bun.serve> | null = null;
	readonly shutdownController = new AbortController();
	resolveShutdown: (() => void) | null = null;
	loops: Array<Promise<void>> = [];

	lastReconcileAttemptAt = 0;
	/** The registry mirror last applied (G4); `undefined` until the first reconcile checks it. */
	appliedMirror: string | undefined;
	appliedMirrorHost: string | undefined;

	/** Image prune (docs/REGISTRY.md R3): at most hourly, after a reconcile, never two at once. */
	lastImagePruneAt = 0;
	imagePruneRunning = false;
	imagePruneWarned = false;
	lastReconcileSuccessAt = 0;
	reconcileFailures = 0;
	heartbeatFailures = 0;

	telemetry: TelemetryClient | null = null;
	telemetryStartWarned = false;
	/** Loopback sink function hosts POST Analytics Engine datapoints to (docs/FUNCTIONS.md §4.5). */
	analyticsSink: AnalyticsSink | null = null;
	heartbeatWasFailing = false;
	pullBeforeConverge = false;
	volumeInventory: VolumeInventory | null = null;
	volumeInventoryAt = 0;
	/** Native studio front (plan 22), loaded only once desired state first enables it. */
	studioFront: Promise<StudioFront> | null = null;
	studioUpdates: Promise<void> = Promise.resolve();
	/** Container console front (D127), created once desired state first opens it. */
	consoleFront: ConsoleFront | null = null;

	readonly reconcileBackoff = new Backoff(1_000, 30_000);
	readonly heartbeatBackoff = new Backoff(5_000, 60_000);

	/**
	 * Atomically replace the one state file Caddy stats: write the new word first, then remove the
	 * others, so a probe never lands in an empty directory and sees an invented reason.
	 */
	healthWriteChain: Promise<void> = Promise.resolve();

	constructor(config: AgentConfig) {
		this.config = config;
		this.accessCache = new AccessDecisionCache(config.accessCacheMs);
		// Redeemed callback ids survive a restart, so a one-time token cannot be replayed on the
		// same ingress after an update (HA-PLAN H17).
		this.usedTokens = new UsedTokenCache({ file: join(config.dataDir, 'redeemed-tokens.json') });
		this.ingressSecretsStore = new IngressSecretsStore(config.dataDir);
		// HA-PLAN H19 lame duck: 503 while still serving for `ingress.drainSeconds`, then stop.
		this.lameDuck = new LameDuck({
			drainSeconds: () => this.ingress?.drainSeconds ?? 0,
			onChange: (draining) =>
				draining
					? this.writeIngressHealthWord(ingressHealthWords.draining)
					: this.refreshIngressHealth(),
		});
		this.store = new DesiredStateStore(config.dataDir);
		this.control = new ControlEndpoints({
			dataDir: config.dataDir,
			initialUrl: config.controlUrl,
			log: (level, message) => log(level, message),
		});
		// The socket path is what makes `controlUrl/readyz` this host's control plane. Without one, an
		// explicit local URL is required: reading the public origin would report another node.
		this.controlReadyzUrl =
			config.controlLocalUrl ??
			(config.controlSocket ? `${config.controlUrl.replace(/\/+$/, '')}/readyz` : null);
		this.releases = new ReleaseManager(config.dataDir);
		this.caddy = new CaddyAdmin(config.caddyAdminSocket);
		this.stats = new StatsCollector(config.dataDir);
		this.hardware = new HardwareCollector();
		this.nodeCertificate = new NodeCertificateManager(config.dataDir, config.nodeId);
		const nodeCertificate = this.nodeCertificate.ensure();
		this.nodeCa = new NodeCaIdentity(config.dataDir, config.nodeId, { log: (level, message) => log(level, message) });
		this.serviceForwarder = new ServiceForwarder({
			log: (level, message) => log(level, message),
			...(nodeCertificate ? { certificate: nodeCertificate } : {}),
		});
		this.certificateDelivery = new CertificateDelivery({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			dataDir: config.dataDir,
			log,
		});
		this.certs = config.certProbe
			? new CertProbe(
					() =>
						certProbeTargets(
							this.desired ? this.contentDomain(this.desired) : config.contentDomain,
							config.platformHost,
							// Verified custom domains: a certificate here is what makes them `active`.
							(this.desired?.domains ?? []).map((domain) => domain.host),
						),
					tlsCertReader(config.certProbe),
				)
			: null;
		this.helper = new HelperClient(config.helperSocket);
		this.gatewayNetworks = new GatewayNetworks({
			resolve: (names) => this.helper.endpointNetworks(names),
			statePath: join(config.dataDir, 'gateway-networks.json'),
			log,
		});
		this.dataplaneSync = new DataplaneSync({
			statePath: join(config.dataDir, 'dataplane-state.json'),
			helper: this.helper,
			version: BUILD_VERSION,
			log,
		});
		this.identity = new WorkloadIdentityBroker({
			mint: (id, audience, signal) => this.fetchWorkloadIdentity(id, audience, signal),
			helper: this.helper,
			log,
		});
		this.mail = new MailBridge({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			socketPath: process.env.YOAL_MAIL_SOCKET?.trim() || '/run/yoal/mail.sock',
			helper: this.helper,
			log,
		});
		this.aiGatewaySync = new AiGatewayConfigSync({ helper: this.helper, log });
		this.poolIdentity = new IdentityBridge({
			socketPath: process.env.YOAL_IDENTITY_SOCKET?.trim() || '/run/yoal/identity.sock',
			helper: this.helper,
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			version: config.agentVersion,
			onStatusChange: () => {
				// Health changes the Caddy fallback decision, so converge even when desired state is
				// unchanged (a recovered unit must get its assigned pools back).
				this.convergedVersion = null;
			},
			log,
		});
		this.storage = new StorageRequester(config.storageStateFile, config.storageRequestFile);
		this.logDrain = new WorkloadLogDrain({
			helper: this.helper,
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			statePath: join(config.dataDir, 'workload-log-cursors.json'),
			intervalMs: config.logDrainIntervalMs,
			log,
		});
		this.platformLogDrain = new PlatformLogDrain({
			helper: this.helper,
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			statePath: join(config.dataDir, 'platform-log-cursors.json'),
			log,
		});
		this.runLease = new RunLeaseClock({ path: join(config.dataDir, 'run-lease.json'), log });
		this.logRecords = new NodeLogBatcher({
			post: (batch) => postNodeLogBatch({ controlUrl: config.controlUrl, nodeToken: config.nodeToken }, batch),
		});
		this.workloads = new WorkloadRuntime({
			runLeaseValid: (ttlSeconds) => this.runLease.valid(ttlSeconds),
			helper: this.helper,
			releases: this.releases,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			sliceMemoryMb: config.workloadSliceMb,
			socketDir: config.workloadSocketDir,
			healthTimeoutMs: config.workloadHealthTimeoutMs,
			statePath: join(config.dataDir, 'workloads-state.json'),
			bootId: readBootId(),
			log,
			onIdentity: (workload, identity) => {
				if (identity) this.identity.hold(workload.id, identity);
			},
			ensureIdentity: (workload, signal) => this.identity.refresh([workload], signal),
			// docs/AI.md §10: lifecycle lines beside the model server's own output.
			onAiServerEvent: (workload, level, message) =>
				this.logRecords.add(
					{ kind: 'workload', workloadId: workload.id },
					{
						ts: Date.now(),
						source: 'system',
						channel: 'system',
						severityNumber: SEVERITY_NUMBER[level],
						body: message,
						attributes: {},
						resource: {},
					},
				),
			onAiServerReport: () => this.wakeHeartbeat(),
			// docs/LOGS.md LP7: OTEL_* for process/container apps, never replacing the app's own.
			...(config.otlpLogs
				? {
						extraEnv: (workload: WorkloadDesired, env: Readonly<Record<string, string>>) => {
							const secret = this.logsSecret();
							return secret ? otlpWorkloadEnv(workload, env, { secret, port: config.functionAnalyticsPort }) : {};
						},
					}
				: {}),
		});
		this.databaseStats = new DatabaseStatsSampler({ source: this.workloads, log });
		this.databaseBackups = new DatabaseBackupRunner({ helper: this.helper, spoolDir: join(config.dataDir, 'tmp'), log });
		this.appVolumes = new AppVolumeRunner({ helper: this.helper, spoolDir: join(config.dataDir, 'tmp'), log });
		this.volumeProfiles = new VolumeProfileRunner({ helper: this.helper, log });
		this.pools = new PoolRunner({
			helper: this.helper,
			nodeId: () => config.nodeId,
			controlUrl: config.controlUrl,
			nodeToken: () => config.nodeToken,
			log,
		});
		this.nodeEnv = new NodeEnvRunner({
			helper: this.helper,
			controlUrl: config.controlUrl,
			nodeToken: () => config.nodeToken,
			statePath: join(config.dataDir, 'node-env.json'),
			log,
		});
		this.linkTests = new LinkTestRunner({ log });
		this.shareMounts = new ShareMountRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			log,
		});
		this.diskMounts = new DiskMountRunner({ helper: this.helper, log });
		this.databasePitr = new DatabasePitrRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			log,
		});
		this.databaseRotations = new DatabaseRotationRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			log,
		});
		this.databaseCredentials = new DatabaseCredentialRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			log,
		});
		this.studioPrincipals = new StudioPrincipalRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			log,
		});
		this.databasePoolerRestarts = new DatabasePoolerRestartRunner({ helper: this.helper, log });
		this.databaseReplication = new DatabaseReplicationRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			runtime: this.workloads,
			log,
			// HA-FAST H37 (D300): a promotion or rewind result is reported at once.
			onResult: () => this.wakeHeartbeat(),
		});
		// HA-FAST H42 (D305): the member machine probes fresh every pass; the heartbeat reuses it.
		this.memberStatusCache = new MemberStatusCache((id) => this.helper.memberStatus(id));
		this.databaseDurability = new DatabaseDurabilityRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			nodeId: config.nodeId,
			helper: this.helper,
			log,
			memberStatus: (id) => this.memberStatusCache.recent(id),
		});
		this.memberPeer = new MtlsMemberPeerTransport(config.nodeId);
		this.memberArbiter = new DynamicMemberLeaseArbiter({
			dataDir: config.dataDir,
			peerReady: () => this.memberPeer.ready && this.memberRpc.listening,
			log: (level, message) => log(level, message),
		});
		this.databaseMember = new DatabaseMemberRunner({
			nodeId: config.nodeId,
			helper: memberOperations({
				memberStatus: (id) => this.memberStatusCache.fresh(id),
				fenceWorkload: (id, mode) => this.helper.fenceWorkload(id, mode),
				replicaPromote: (id, databaseId, options) => this.helper.replicaPromote(id, databaseId, options),
				syncConfigure: (id, names) => this.helper.syncConfigure(id, names),
			}),
			arbiter: this.memberArbiter,
			peer: this.memberPeer,
			log: (level, message) => log(level, message),
			// HA-FAST H37 (D300): the control plane learns of a promotion or fence at once.
			onEvent: (event) => {
				if (MEMBER_WAKE_EVENTS.has(event.kind)) this.wakeHeartbeat();
			},
		});
		this.memberRpc = new MemberRpcServer(
			config.nodeId,
			{
				getRole: async (databaseId) => {
					const report = this.databaseMember.reports().find((r) => r.databaseId === databaseId);
					if (report) {
						return {
							databaseId,
							nodeId: config.nodeId,
							role: report.role,
							generation: report.generation,
							epoch: report.epoch,
							streaming: report.streaming,
							inRecovery: report.inRecovery,
							lsn: report.lsn,
							readOnly: report.readOnly,
							observedAt: report.observedAt,
						};
					}
					const desiredDb = this.desired?.databaseMembers?.find((m) => m.databaseId === databaseId);
					const member = desiredDb?.members.find((m) => m.nodeId === config.nodeId);
					if (!desiredDb || !member) return null;
					const workloadId = member.workloadId ?? (member.role === 'primary' ? databaseId : null);
					if (!workloadId) return null;
					const st = await memberOperations(this.helper).status(workloadId).catch(() => null);
					if (!st) return null;
					const role = st.inRecovery ? (st.streaming ? 'streaming' : 'rewind') : st.readOnly ? 'fenced' : 'primary';
					return {
						databaseId,
						nodeId: config.nodeId,
						role,
						generation: desiredDb.generation,
						epoch: desiredDb.leaseEpoch,
						streaming: st.streaming,
						inRecovery: st.inRecovery,
						lsn: st.lsn,
						readOnly: st.readOnly,
						observedAt: new Date().toISOString(),
					};
				},
				onKeepAlive: (databaseId, peerNodeId) => {
					this.memberPeer.recordKeepAlive(databaseId, peerNodeId);
				},
				onFenceNotice: (databaseId, _peerNodeId, notice) => {
					this.databaseMember.receiveFenceNotice(databaseId, notice);
				},
			},
			(level, message) => log(level, message),
		);
		// Must equal the helper's YOAL_HELPER_REPLICATION_DIR (the installer uses /var/lib/yoal/agent).
		this.replicaLinks = new ReplicaLinkForwarder({
			root: join(config.dataDir, 'replication'),
			log: (level, message) => log(level, message),
			...(nodeCertificate ? { certificate: nodeCertificate } : {}),
		});
		this.nodeUpdate = new NodeUpdateRunner({
			helper: this.helper,
			currentVersion: config.agentVersion,
			statePath: join(config.dataDir, 'node-update.json'),
			log,
		});
		this.controlRollback = new ControlRollbackRunner({
			helper: this.helper,
			statePath: join(config.dataDir, 'control-rollback.json'),
			log,
		});
		// Buckets and scoped keys are desired state converged over the loopback S3/admin API; the
		// root key and user secrets stay in the workload runtime's memory (S4).
		this.storageAdmin = new StorageReconciler({ source: this.workloads, log });
		this.storageStats = new StorageStatsSampler({ source: this.workloads, log });
		// Bucket replication links this node runs (§12): copies objects to or from a peer instance
		// through the peer node's gateway, with each link's scoped key. Progress rides the heartbeat.
		this.storageReplicator = new StorageReplicator({
			source: this.workloads,
			statePath: join(config.dataDir, 'storage-replication.json'),
			log,
		});
		// Broker samples (D123) over each broker's own client connection; the password is fetched
		// from the activation on demand and kept only in the open connection.
		this.brokerStats = new BrokerStatsSampler({
			source: this.workloads,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			log,
		});
		// Scale to zero, the runaway watchdog and cron all run on the node (FN4, FN5, FN9).
		this.functions = new FunctionScheduler({
			helper: this.helper,
			socketDir: config.workloadSocketDir,
			statePath: join(config.dataDir, 'function-cron-state.json'),
			// Without the access log there is no request signal; never idle-stop a serving host.
			activityEnabled: Boolean(config.caddyAccessLog),
			// Open requests and WebSockets keep a host up (D476).
			inFlight: (signal) => this.caddy.upstreamRequests(signal),
			// Reuse fresh heartbeat status snapshots (< 5 s old) to avoid duplicate systemctl spawns (H4).
			cachedStatus: (id) => this.workloads.freshStatus(id, 5_000),
			log,
		});
		this.kubernetes = new KubernetesSync({
			helper: this.helper,
			spoolDir: join(config.dataDir, 'tmp'),
			fetchManifests: (machineId, signal) => this.fetchKubernetesManifests(machineId, signal),
			isRunning: (machineId) => this.workloads.currentReports().some((report) => report.id === machineId && report.status === 'running'),
			log,
		});
		// Function queues on managed brokers (D112): pull batches and deliver them to the shim.
		this.functionQueues = new FunctionQueueConsumers({
			socketDir: config.workloadSocketDir,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			noteActivity: (projectId) => this.functions.noteActivity(projectId),
			log,
		});
		// Event notifications (D122): publish the control plane's outbox into local brokers.
		this.eventPublisher = new EventPublisher({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			log,
		});
		// Queue and function tools (D124): run the control plane's one-shot tasks for this node.
		this.nodeTasks = new NodeTaskRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			socketDir: config.workloadSocketDir,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			workloadStatus: async (id) => (await this.helper.status(id)).status,
			noteActivity: (projectId) => this.functions.noteActivity(projectId),
			log,
		});
		this.uptimeProbes = new UptimeProbeRunner({ controlUrl: config.controlUrl, nodeToken: config.nodeToken, log });
		// Job runs (plan 09): lease, start through the helper, watch, drain output, report.
		this.jobs = new JobRunner({
			controlUrl: config.controlUrl,
			nodeToken: config.nodeToken,
			helper: this.helper,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			statePath: join(config.dataDir, 'jobs-state.json'),
			log,
		});
		// Release commands (HA-PLAN H25): desired-state tasks, started before their deadline, run
		// once, killed by the node's own clock even while the control plane is unreachable.
		this.releaseCommands = new ReleaseCommandRunner({
			helper: this.helper,
			releases: this.releases,
			fetchActivation: (id, signal) => this.fetchWorkloadActivation(id, signal),
			statePath: join(config.dataDir, 'release-commands-state.json'),
			log,
		});
	}
}

Object.assign(
	AgentRuntime.prototype,
	lifecycleMethods,
	desiredStateMethods,
	convergeMethods,
	workloadMethods,
	edgeMethods,
	heartbeatMethods,
	dataPathMethods,
	databaseMethods,
	storageMethods,
	nodeOpsMethods,
	telemetryMethods,
	metricsMethods,
);
