import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import {
	nodeDrillPollSchema,
	MEMBER_RPC_DEFAULT_PORT,
	ingressHealthWords,
	workloadActivationSchema,
	type DesiredState,
	type IngressActivation,
	type IngressDesired,
	type IngressHealth,
	type PublicDatabaseListener,
	type VolumeInventory,
	type WireguardStatus,
	type WorkloadActivation,
	type WorkloadDesired,
	SEVERITY_NUMBER,
} from '@yoal/contracts';
import { AiGatewayConfigSync } from '../ai-gateway-sync.ts';
import type { AnalyticsSink } from '../analytics-sink.ts';
import { AppVolumeRunner } from '../app-volumes.ts';
import { DynamicMemberLeaseArbiter } from '../arbiter-transport.ts';
import { BROKER_STATS_INTERVAL_MS, BrokerStatsSampler } from '../broker-stats.ts';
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
import { DATABASE_STATS_INTERVAL_MS, DatabaseStatsSampler } from '../database-stats.ts';
import { DataplaneSync } from '../dataplane-sync.ts';
import type { DataplaneConsumerDiscoveryEntry, DataplaneStatus } from '../dataplane.ts';
import { DiskMountRunner } from '../disk-mounts.ts';
import { accessLogHosts, EdgeRequestLogs } from '../edge-request-logs.ts';
import { EdgeStatusTracker } from '../edge-status.ts';
import { ServiceForwarder } from '../endpoints.ts';
import { EventPublisher } from '../event-publisher.ts';
import { FunctionQueueConsumers } from '../function-queues.ts';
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
import {
	loadLogsSecret,
	LOG_RECORDS_INTERVAL_MS,
	NodeLogBatcher,
	postNodeLogBatch,
	runLogRecordsLoop,
} from '../log-records.ts';
import { MailBridge } from '../mail-bridge.ts';
import { MemberRpcServer, MtlsMemberPeerTransport } from '../member-rpc.ts';
import { MemberStatusCache } from '../member-status-cache.ts';
import { NodeCaIdentity } from '../node-ca.ts';
import { NodeCertificateManager } from '../node-cert.ts';
import { NodeEnvRunner } from '../node-env.ts';
import { NodeTaskRunner } from '../node-tasks.ts';
import { NodeUpdateRunner } from '../node-update.ts';
import { OfflineDrill, runOfflineDrillLoop } from '../offline-drill.ts';
import { OtlpLogsReceiver, otlpWorkloadEnv } from '../otlp-logs.ts';
import { PlatformLogDrain } from '../platform-log-drain.ts';
import { PoolRunner } from '../pools.ts';
import { PublicDatabaseProxy, type PublicDbCertificate } from '../public-db.ts';
import { ReleaseManager } from '../releases.ts';
import { ReplicaLinkForwarder } from '../replica-links.ts';
import { RunLeaseClock, leaseState } from '../run-lease.ts';
import { WorkloadRuntime } from '../runtime.ts';
import { ShareMountRunner } from '../share-mounts.ts';
import { DesiredStateStore } from '../state.ts';
import { StatsCollector } from '../stats.ts';
import { StorageReconciler, STORAGE_RECONCILE_INTERVAL_MS } from '../storage-admin.ts';
import { StorageReplicator } from '../storage-replicator.ts';
import { StorageStatsSampler, STORAGE_STATS_INTERVAL_MS } from '../storage-stats.ts';
import { StorageRequester } from '../storage.ts';
import type { StudioFront } from '../studio/front.ts';
import { StudioPrincipalRunner } from '../studio/principal.ts';
import {
	postTelemetryBatch,
	runTelemetryLoop,
	TELEMETRY_FLUSH_INTERVAL_MS,
	TELEMETRY_POLL_MAX_MS,
	TELEMETRY_POLL_MIN_MS,
	TELEMETRY_START_RETRY_MS,
	TelemetryClient,
} from '../telemetry.ts';
import { UptimeProbeRunner } from '../uptime-probes.ts';
import { UsedTokenCache } from '../verify.ts';
import { VolumeProfileRunner } from '../volume-profiles.ts';
import { WakeLatch } from '../wake-latch.ts';
import { WorkloadIdentityBroker, parseIdentityResponse } from '../workload-identity.ts';
import { AccessDecisionCache } from '../yoal-access.ts';
import { convergeMethods, type ConvergeMethods } from './converge.ts';
import { desiredStateMethods, type DesiredStateMethods } from './desired-state.ts';
import { edgeMethods, type EdgeMethods } from './edge.ts';
import { heartbeatMethods, type HeartbeatMethods } from './heartbeat.ts';
import { lifecycleMethods, type LifecycleMethods } from './lifecycle.ts';
import { formatMetric, escapeLabel } from './metrics.ts';
import { Backoff, errorText, sleep, log, readBootId } from './util.ts';

/** Member events the control plane is waiting on; each wakes the heartbeat (HA-FAST H37). */
const MEMBER_WAKE_EVENTS: ReadonlySet<string> = new Set(['promoted', 'fenced', 'fence-failed', 'promotion-failed']);

/** Unreferenced images are pruned at most this often (docs/REGISTRY.md R3). */
const IMAGE_PRUNE_INTERVAL_MS = 60 * 60_000;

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
		EdgeMethods,
		HeartbeatMethods {}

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
	lastDataplaneStatus: DataplaneStatus | null = null;
	watchdog: { enabled: boolean; stop(): void } = { enabled: false, stop: () => undefined };
	readonly nodeCertificate: NodeCertificateManager;
	/** The install-CA key, CSR and leaf (HA-PLAN H24 "Trust"); idle until desired state has `nodeTrust`. */
	readonly nodeCa: NodeCaIdentity;
	/** Set once the helper's endpoint guard is in place; gateway listeners wait for it. */
	endpointGuardReady = false;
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
	/** The dashboard's agent.env settings (Platform → Environment → Values → Nodes). */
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
		this.nodeCa = new NodeCaIdentity(config.dataDir, config.nodeId, { log: (level, message) => log(level, message) });
		this.serviceForwarder = new ServiceForwarder({
			log: (level, message) => log(level, message),
			...(this.nodeCertificate.ensure() ? { certificate: this.nodeCertificate.ensure()! } : {}),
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
			...(this.nodeCertificate.ensure() ? { certificate: this.nodeCertificate.ensure()! } : {}),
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

	/**
	 * Secret values are fetched only when a workload is (re)applied, straight from the control
	 * plane, and handed to the helper. They never touch desired-state.json (D18, D23).
	 */
	async fetchWorkloadActivation(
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
	}

	/** A fresh workload token from the control plane, for the file or the metadata endpoint. */
	async fetchWorkloadIdentity(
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
	}

	/**
	 * Poll starting cloud-shell containers every 350 ms (up to 20 s) so the control plane hears
	 * `running` (or `failed`) right after Podman brings the container up instead of waiting for
	 * the next 10 s heartbeat tick. Coalesced to one watcher at a time.
	 */
	async watchStartingCloudShells(): Promise<void> {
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
	}

	/**
	 * The platform registry's pull-through cache (G4): Podman mirrors for docker.io/ghcr.io/quay.io
	 * point at the registry, and root logs in there with this node's token. Re-applied when the
	 * desired mirror changes and once after every agent start (the auth file lives in /run).
	 */
	async applyRegistryMirror(state: DesiredState): Promise<void> {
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
	}

	/**
	 * Ask the helper to drop images no unit or container references (R3). Every deploy of a new
	 * digest otherwise leaves the old image on disk. Failures are logged once and retried next hour.
	 */
	async maybePruneImages(): Promise<void> {
		if (this.imagePruneRunning || Date.now() - this.lastImagePruneAt < IMAGE_PRUNE_INTERVAL_MS) return;
		this.imagePruneRunning = true;
		this.lastImagePruneAt = Date.now();
		try {
			const result = await this.helper.pruneImages();
			this.imagePruneWarned = false;
			if (result.removed > 0)
				log('info', `Image prune removed ${result.removed} image(s), ${Math.round(result.reclaimedBytes / 1048576)} MiB; kept ${result.kept}`);
		} catch (error) {
			if (!this.imagePruneWarned) log('warn', `Image prune failed: ${errorText(error)}`);
			this.imagePruneWarned = true;
		} finally {
			this.imagePruneRunning = false;
		}
	}

	/** Dump/restore tasks run beside the normal reconcile loop; they never block static serving. */
	async databaseBackupLoop(): Promise<void> {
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
	}

	/** Mount missing shares and unmount removed ones; a change refreshes the volume inventory. */
	async convergeShareMounts(state: DesiredState): Promise<void> {
		try {
			// Share linking keys off the inventory, so re-read it on the next heartbeat.
			if (await this.shareMounts.runOnce(state, this.shutdownController.signal)) this.volumeInventoryAt = 0;
		} catch (error) {
			log('error', `Share mount converge failed: ${errorText(error)}`);
		}
	}

	/** Mount missing partitions and unmount removed ones; a change refreshes the volume inventory. */
	async convergeDiskMounts(state: DesiredState): Promise<void> {
		try {
			// Adoption keys off the inventory, so re-read it on the next heartbeat.
			if (await this.diskMounts.runOnce(state, this.shutdownController.signal)) this.volumeInventoryAt = 0;
		} catch (error) {
			log('error', `Partition mount converge failed: ${errorText(error)}`);
		}
	}

	/** Re-check share and disk mounts between reconciles: retries failures, notices drops. */
	async shareMountLoop(): Promise<void> {
		while (this.running) {
			await sleep(15_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state) continue;
			if (state.shareMounts.length > 0 || state.shareUnmounts.length > 0) await this.convergeShareMounts(state);
			if (state.diskMounts.length > 0 || state.diskUnmounts.length > 0) await this.convergeDiskMounts(state);
		}
	}

	/**
	 * Disk pools (docs/POOLFS.md §7): converge through the helper, refresh status for the
	 * heartbeat, and start the next speed test. Nothing happens while `pools` is absent.
	 */
	async poolLoop(): Promise<void> {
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
	}

	/** The dashboard's agent.env settings: applying one restarts this process (through the helper). */
	async nodeEnvLoop(): Promise<void> {
		while (this.running) {
			await sleep(15_000, this.shutdownController.signal);
			if (!this.running) break;
			await this.nodeEnv.reconcile(this.desired).catch((error) => log('warn', `Agent settings: ${errorText(error)}`));
		}
	}

	/** Starts the next storage benchmark; it runs in the background and reports in the heartbeat. */
	async volumeProfileLoop(): Promise<void> {
		while (this.running) {
			await sleep(5_000, this.shutdownController.signal);
			if (!this.running) break;
			const state = this.desired;
			if (!state || state.volumeProfileTasks.length === 0) continue;
			void this.volumeProfiles.runOnce(state, this.shutdownController.signal)?.catch((error) => {
				log('warn', `Volume profile round failed: ${errorText(error)}`);
			});
		}
	}

	/**
	 * Self-fencing (docs/CLUSTERING.md §8.4). Whenever the set of leased workloads this node must
	 * hold back changes (a lease ran out, or contact came back), converge once from the desired
	 * state already in hand: the runtime removes the fenced units, or starts them again.
	 */
	async runLeaseLoop(): Promise<void> {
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
	}

	/**
	 * Links to the other nodes (docs/CLUSTERING.md §4.6): pick up link tests quickly, and sample a
	 * round trip to every peer about twice a minute. Both run beside the reconcile loop.
	 */
	async linkTestLoop(): Promise<void> {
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
	}

	/** App-volume work beside the reconcile loop; snapshots and restores run in the background. */
	async appVolumeLoop(): Promise<void> {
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
	}

	/** PITR tasks are additive to the logical backup loop and only exist when the flag is on. */
	async databasePitrLoop(): Promise<void> {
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
	}

	/** Dashboard node updates (D99); its own loop because a download can take minutes. */
	async nodeUpdateLoop(): Promise<void> {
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
	}

	async databasePoolerRestartLoop(): Promise<void> {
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
	}

	/** Interrupt `databaseReplicationLoop()`'s 5 s sleep (HA-FAST H37). */
	wakeReplication(): void {
		this.replicationWake.notify();
	}

	async databaseReplicationLoop(): Promise<void> {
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
	}

	async databaseDurabilityLoop(): Promise<void> {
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
	}

	async databaseRotationLoop(): Promise<void> {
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
	}

	async databaseCredentialLoop(): Promise<void> {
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
	}

	/**
	 * Workload identity (IAM.md I18). The runtime recovers a token during converge; this loop
	 * rotates delivered tokens at 50% of their lifetime without touching desired state or restarting
	 * a unit. `retain` drops workloads that left this node.
	 */
	async identityLoop(): Promise<void> {
		while (this.running) {
			await sleep(30_000, this.shutdownController.signal);
			if (!this.running || !this.desired) continue;
			if (this.desired !== this.lastIdentityDesired) {
				this.lastIdentityDesired = this.desired;
				this.identity.retain(new Set(this.desired.workloads.map((workload) => workload.id)));
			}
			try {
				await this.identity.refresh(this.workloads.identityWorkloads(), this.shutdownController.signal);
			} catch (error) {
				if (!this.running) break;
				log('warn', `Workload identity refresh failed: ${errorText(error)}`);
			}
		}
	}

	/**
	 * Offline drills (D235, D500): parks with zero wakeups while no drill is active, wakes at once
	 * when `pullDesiredState` arms a drill, and asks the control plane every `nodeDrillLimits.pollMs`
	 * (5 s) whether it was cancelled while sleeping at most 1 s to notice `endsAt`.
	 */
	async offlineDrillLoop(): Promise<void> {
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
	}

	/**
	 * Hand forwarders, replica links and public-DB listeners to `yoal-dataplane.service` (H30).
	 * Closes embedded listeners before first activation so there are zero port conflicts.
	 */
	async syncDataplane(state: DesiredState): Promise<void> {
		try {
			const listeners = state.publicDatabases ?? [];
			const firewallReady = await this.preparePublicDatabasePrerequisites(listeners);
			if (!this.dataplaneActive) {
				this.serviceForwarder.close();
				this.publicDb.close();
				await this.replicaLinks.close();
			}
			const trustMaterial = this.nodeCa.material(state.nodeTrust);
			const nodeCert = this.nodeCertificate.ensure();
			const rpcPort = state.agentPlane?.memberRpcPort ?? MEMBER_RPC_DEFAULT_PORT;
			const consumerDiscovery: DataplaneConsumerDiscoveryEntry[] = [];
			if (state.agentPlane?.consumerDiscovery && state.databaseMembers?.length) {
				const byDb = new Map(state.databaseMembers.map((m) => [m.databaseId, m]));
				for (const ep of state.serviceEndpoints) {
					if (ep.kind !== 'database' || (ep.role && ep.role !== 'primary')) continue;
					const desiredDb = byDb.get(ep.serviceId);
					if (!desiredDb || desiredDb.members.length < 2) continue;
					const members = desiredDb.members
						.filter((m): m is typeof m & { address: string; providerPort: number } =>
							Boolean(m.address) && typeof m.providerPort === 'number' && m.providerPort > 0,
						)
						.map((m) => ({
							nodeId: m.nodeId,
							address: m.address,
							providerPort: m.providerPort,
							fingerprint: null,
						}));
					if (members.length >= 2) {
						consumerDiscovery.push({
							databaseId: ep.serviceId,
							localPort: ep.localPort,
							...(ep.gatewayAddress ? { gatewayAddress: ep.gatewayAddress } : {}),
							memberRpcPort: rpcPort,
							minGeneration: desiredDb.generation,
							members,
						});
					}
				}
			}
			const status = await this.dataplaneSync.apply({
				version: 1,
				desiredStateVersion: state.version,
				nodeId: this.config.nodeId,
				dataDir: this.config.dataDir,
				serviceEndpoints: state.serviceEndpoints,
				readEndpoints: state.readEndpoints ?? [],
				serviceProviders: state.serviceProviders,
				gatewayAllowed: this.endpointGuardReady,
				trust: trustMaterial
					? {
							keyPem: trustMaterial.keyPem,
							certPem: trustMaterial.certPem,
							caBundlePem: trustMaterial.caBundlePem,
							revokedSerials: [...trustMaterial.revokedSerials],
							generation: trustMaterial.generation,
						}
					: null,
				nodeCertificate: nodeCert ? { certPem: nodeCert.certPem, keyPem: nodeCert.keyPem } : null,
				databaseReplicaLinks: state.databaseReplicaLinks ?? [],
				publicDatabases: {
					listeners,
					firewallReady,
					helperOutdated: this.publicDbHelperOutdated,
					certificates: [...this.publicDbCertificates.entries()],
				},
				...(consumerDiscovery.length > 0 ? { consumerDiscovery } : {}),
			});
			this.lastDataplaneStatus = status;
			if (status) {
				this.dataplaneActive = true;
			} else {
				// Helper did not have the dataplane verb or unit failed to start: fall back to embedded
				// forwarders so workloads are never left without DB connectivity.
				this.dataplaneActive = false;
				log('warn', 'yoal-dataplane did not come up; falling back to embedded forwarders');
				this.serviceForwarder.converge(state.serviceEndpoints, state.serviceProviders, {
					...(state.readEndpoints ? { readEndpoints: state.readEndpoints } : {}),
					trust: trustMaterial,
					gatewayAllowed: this.endpointGuardReady,
				});
				this.publicDb.converge(listeners, {
					firewallReady,
					helperOutdated: this.publicDbHelperOutdated,
					certificates: this.publicDbCertificates,
				});
				await this.replicaLinks.converge(state.databaseReplicaLinks ?? []);
			}
		} catch (error) {
			log('error', `Dataplane sync failed: ${errorText(error)}`);
		}
	}

	/** Apply per-port firewall rules & copy TLS certs for public DB listeners; returns whether firewall is ready. */
	async preparePublicDatabasePrerequisites(listeners: PublicDatabaseListener[]): Promise<boolean> {
		if (listeners.length === 0 && !this.publicDbReported) {
			if (this.publicDbCertificates.size > 0) this.publicDbCertificates.clear();
			this.publicDbCertNames = '';
			return this.publicDbFirewallKey === '[]';
		}
		if (listeners.length > 0) this.publicDbReported = true;
		let memo = this.publicDbMemo;
		if (!memo || memo.listeners !== listeners) {
			const rules = listeners.map((listener) => ({ port: listener.port, allow: [...listener.allow].sort() })).sort((a, b) => a.port - b.port);
			const key = JSON.stringify(rules);
			const names = [...new Set(listeners.flatMap((listener) => listener.certificateNames))].sort();
			memo = { listeners, rules, key, names, namesKey: names.join(',') };
			this.publicDbMemo = memo;
		}
		const { rules, key, names, namesKey } = memo;
		// A node that never served a listener leaves the helper alone (and older helpers quiet).
		if (key !== this.publicDbFirewallKey && (listeners.length > 0 || this.publicDbReported)) {
			try {
				const applied = await this.helper.publicDbFirewall(rules);
				this.publicDbHelperOutdated = applied === null;
				this.publicDbFirewallKey = applied === null ? null : key;
			} catch (error) {
				this.publicDbFirewallKey = null;
				log('warn', `Public database firewall not applied, listeners stay closed: ${errorText(error)}`);
			}
		}
		const missing = listeners.some((listener) => !listener.certificateNames.some((name) => this.publicDbCertificates.has(name)));
		const age = Date.now() - this.publicDbCertsAt;
		if (names.length === 0) {
			if (this.publicDbCertificates.size > 0) this.publicDbCertificates.clear();
			this.publicDbCertNames = '';
		} else if (!this.publicDbHelperOutdated && (namesKey !== this.publicDbCertNames || age > 10 * 60_000 || (missing && age > 60_000))) {
			this.publicDbCertsAt = Date.now();
			this.publicDbCertNames = namesKey;
			try {
				const results = (await this.helper.publicDbTls(names)) ?? [];
				const next = new Map<string, PublicDbCertificate>();
				for (const result of results) {
					if (!result.found || !result.certPath || !result.keyPath) continue;
					const [certPem, keyPem] = await Promise.all([fs.readFile(result.certPath, 'utf8'), fs.readFile(result.keyPath, 'utf8')]);
					next.set(result.name, { certPem, keyPem });
				}
				this.publicDbCertificates = next;
			} catch (error) {
				log('warn', `Copying public database certificates failed: ${errorText(error)}`);
			}
		}
		return this.publicDbFirewallKey === key;
	}

	/**
	 * Public database access (docs/DATABASES.md §19.4, D241): apply the helper's per-port firewall
	 * when the rule set changed (listeners bind only while it is current), keep the `*.db`
	 * certificates copied out of Caddy's storage, then converge the proxy. Never throws.
	 */
	async syncPublicDatabases(listeners: PublicDatabaseListener[]): Promise<void> {
		try {
			const firewallReady = await this.preparePublicDatabasePrerequisites(listeners);
			if (this.dataplaneActive) return;
			this.publicDb.converge(listeners, {
				firewallReady,
				helperOutdated: this.publicDbHelperOutdated,
				certificates: this.publicDbCertificates,
			});
		} catch (error) {
			log('error', `Public database converge failed: ${errorText(error)}`);
		}
	}

	/** The node-local logs secret, created on first use. Null (and logged once) when the data dir refuses it. */
	logsSecret(): Buffer | null {
		if (this.logsSecretValue !== undefined) return this.logsSecretValue;
		try {
			this.logsSecretValue = loadLogsSecret(this.config.dataDir);
		} catch (error) {
			log('warn', `Log records disabled: cannot create ${join(this.config.dataDir, 'logs.key')}: ${errorText(error)}`);
			this.logsSecretValue = null;
		}
		return this.logsSecretValue;
	}

	/**
	 * Ship buffered access, OTLP and AI server lifecycle records on demand (D500): parks with zero
	 * wakeups while empty, coalesces up to 2 s (the live-tail floor in docs/LOGS.md §2), or flushes
	 * immediately when a target fills a 1,000-record POST batch.
	 */
	async logRecordsLoop(): Promise<void> {
		await runLogRecordsLoop(
			{
				batcher: this.logRecords,
				intervalMs: LOG_RECORDS_INTERVAL_MS,
				onError: (error) => log('warn', `Log records flush failed: ${errorText(error)}`),
			},
			this.shutdownController.signal,
		);
	}

	async telemetryLoop(): Promise<void> {
		const client = this.telemetry;
		if (!client) return;
		await runTelemetryLoop(
			{
				client,
				minPollMs: TELEMETRY_POLL_MIN_MS,
				maxPollMs: TELEMETRY_POLL_MAX_MS,
				startRetryMs: TELEMETRY_START_RETRY_MS,
				flushIntervalMs: TELEMETRY_FLUSH_INTERVAL_MS,
				onStarted: () => {
					this.telemetryStartWarned = false;
					log('info', `Aggregating access log ${this.config.caddyAccessLog}`);
				},
				onStartError: (error) => {
					if (!this.telemetryStartWarned) {
						this.telemetryStartWarned = true;
						log('warn', `Waiting for access log: ${errorText(error)}`);
					}
				},
				onFlushError: (error) => log('warn', `Telemetry flush failed: ${errorText(error)}`),
				onPollError: (error) => log('warn', `Telemetry tail failed: ${errorText(error)}`),
			},
			this.shutdownController.signal,
		);
	}

	/**
	 * Managed database samples (D57). Independent of the access-log tail, so a node without Caddy
	 * access logging still reports its databases. Credentials stay in the runtime's memory.
	 */
	async databaseStatsLoop(): Promise<void> {
		while (this.running) {
			await sleep(DATABASE_STATS_INTERVAL_MS, this.shutdownController.signal);
			if (!this.running) break;
			try {
				await this.databaseStats.sample();
			} catch (error) {
				log('warn', `Database sampling failed: ${errorText(error)}`);
			}
			try {
				await this.databaseStats.flush((payload) =>
					postTelemetryBatch(
						{
							controlUrl: this.config.controlUrl,
							nodeToken: this.config.nodeToken,
							nodeId: this.config.nodeId,
						},
						payload,
					),
				);
			} catch (error) {
				log('warn', `Database telemetry flush failed: ${errorText(error)}`);
			}
		}
	}

	/**
	 * Bucket and scoped-key convergence (S4, S8). Desired-state changes also trigger a round at
	 * the end of `converge`, so this loop is the repair/retry path.
	 */
	async storageAdminLoop(): Promise<void> {
		while (this.running) {
			try {
				await this.storageAdmin.reconcile();
			} catch (error) {
				log('warn', `Storage reconcile failed: ${errorText(error)}`);
			}
			if (!this.running) break;
			await sleep(STORAGE_RECONCILE_INTERVAL_MS, this.shutdownController.signal);
		}
	}

	/** Object storage usage and per-bucket snapshots (S7), riding the telemetry batch. */
	async storageStatsLoop(): Promise<void> {
		while (this.running) {
			await sleep(STORAGE_STATS_INTERVAL_MS, this.shutdownController.signal);
			if (!this.running) break;
			try {
				await this.storageStats.sample();
			} catch (error) {
				log('warn', `Storage sampling failed: ${errorText(error)}`);
			}
			try {
				await this.storageStats.flush((payload) =>
					postTelemetryBatch(
						{
							controlUrl: this.config.controlUrl,
							nodeToken: this.config.nodeToken,
							nodeId: this.config.nodeId,
						},
						payload,
					),
				);
			} catch (error) {
				log('warn', `Storage telemetry flush failed: ${errorText(error)}`);
			}
		}
	}

	/** Kubernetes manifests (on change) and status samples (once a minute). Idle without machines. */
	async kubernetesLoop(): Promise<void> {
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
	}

	/** A server machine's manifests (they can carry attachment passwords; never cached on disk). */
	async fetchKubernetesManifests(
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
	}

	/** Managed broker samples and stream listings (D123), riding the telemetry batch. */
	async brokerStatsLoop(): Promise<void> {
		while (this.running) {
			await sleep(BROKER_STATS_INTERVAL_MS, this.shutdownController.signal);
			if (!this.running) break;
			try {
				await this.brokerStats.sample(this.shutdownController.signal);
			} catch (error) {
				log('warn', `Broker sampling failed: ${errorText(error)}`);
			}
			try {
				await this.brokerStats.flush((payload) =>
					postTelemetryBatch(
						{
							controlUrl: this.config.controlUrl,
							nodeToken: this.config.nodeToken,
							nodeId: this.config.nodeId,
						},
						payload,
					),
				);
			} catch (error) {
				log('warn', `Broker telemetry flush failed: ${errorText(error)}`);
			}
		}
	}

	metricsText(): string {
		const telemetry = this.telemetry?.stats;
		const workloadReports = this.workloads.currentReports();
		const measurements: Array<[string, string, 'counter' | 'gauge', number]> = [
			['yoal_agent_caddy_up', 'Whether the Caddy admin API is reachable.', 'gauge', this.caddyOk ? 1 : 0],
			['yoal_agent_routes', 'Routes in the current desired state.', 'gauge', this.desired?.routes.length ?? 0],
			['yoal_agent_releases', 'Verified releases on disk.', 'gauge', this.releases.listReleases().length],
			[
				'yoal_agent_workloads_total',
				'Workloads reported by this node.',
				'gauge',
				workloadReports.length,
			],
			[
				'yoal_agent_workloads_running',
				'Workloads currently running.',
				'gauge',
				workloadReports.filter((report) => report.status === 'running').length,
			],
			[
				'yoal_agent_desired_state_version',
				'Version of the last pulled desired state.',
				'gauge',
				this.desired?.version ?? 0,
			],
			['yoal_agent_actual_state_version', 'Version this agent has converged to.', 'gauge', this.actualStateVersion],
			[
				'yoal_agent_reconcile_last_attempt_timestamp_seconds',
				'Unix time of the last reconcile attempt.',
				'gauge',
				this.lastReconcileAttemptAt / 1000,
			],
			[
				'yoal_agent_reconcile_last_success_timestamp_seconds',
				'Unix time of the last successful reconcile.',
				'gauge',
				this.lastReconcileSuccessAt / 1000,
			],
			[
				'yoal_agent_reconcile_failures_total',
				'Desired-state pulls or converges that failed.',
				'counter',
				this.reconcileFailures,
			],
			[
				'yoal_agent_heartbeat_failures_total',
				'Heartbeats that could not be delivered.',
				'counter',
				this.heartbeatFailures,
			],
			[
				'yoal_agent_telemetry_flush_failures_total',
				'Telemetry batches that could not be delivered.',
				'counter',
				telemetry?.flushFailures ?? 0,
			],
			[
				'yoal_agent_telemetry_batches_sent_total',
				'Telemetry batches delivered to the control plane.',
				'counter',
				telemetry?.batchesSent ?? 0,
			],
			[
				'yoal_agent_telemetry_buckets_dropped_total',
				'Telemetry buckets dropped to keep memory bounded.',
				'counter',
				telemetry?.dropped ?? 0,
			],
			[
				'yoal_agent_telemetry_spool_queued',
				'Buckets waiting in the bounded on-disk telemetry spool.',
				'gauge',
				telemetry?.spoolQueued ?? 0,
			],
			[
				'yoal_agent_telemetry_spool_bytes',
				'Bytes used by the bounded on-disk telemetry spool.',
				'gauge',
				telemetry?.spoolBytes ?? 0,
			],
			[
				'yoal_agent_telemetry_spool_dropped_total',
				'Buckets dropped when the telemetry spool reached its bound.',
				'counter',
				telemetry?.spoolDropped ?? 0,
			],
			[
				'yoal_agent_database_samples_dropped_total',
				'Database samples and snapshots dropped to keep memory bounded.',
				'counter',
				this.databaseStats.dropped,
			],
			[
				'yoal_agent_storage_samples_dropped_total',
				'Storage samples and snapshots dropped to keep memory bounded.',
				'counter',
				this.storageStats.dropped,
			],
			[
				'yoal_agent_broker_samples_dropped_total',
				'Broker samples and stream listings dropped to keep memory bounded.',
				'counter',
				this.brokerStats.dropped,
			],
		];

		const lines: string[] = [];
		for (const [name, help, type, value] of measurements) {
			lines.push(`# HELP ${name} ${help}`);
			lines.push(`# TYPE ${name} ${type}`);
			lines.push(`${name} ${formatMetric(value)}`);
		}
		lines.push('# HELP yoal_agent_build_info Agent build metadata.');
		lines.push('# TYPE yoal_agent_build_info gauge');
		lines.push(`yoal_agent_build_info{version="${escapeLabel(this.config.agentVersion)}"} 1`);
		return `${lines.join('\n')}\n`;
	}
}

Object.assign(
	AgentRuntime.prototype,
	lifecycleMethods,
	desiredStateMethods,
	convergeMethods,
	edgeMethods,
	heartbeatMethods,
);
