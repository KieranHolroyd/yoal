import type { Database } from 'bun:sqlite';
import type { YoalDb } from '@yoal/db';
import type { Notifier, CoreConfig } from './config.ts';
import type { AuditService } from './audit.ts';
import type { QuotaService } from './quota.ts';
import type { UsageService } from './usage.ts';
import type { ConditionalStore, ObjectStore } from './object-store.ts';
import type { TelemetryStore } from './telemetry.ts';
import type { ClickHouseLogStore } from './log-store/clickhouse-store.ts';
import type { LogIndexer } from './log-indexer.ts';
import type { MetricsExporter } from './metrics-export.ts';
import type { PlatformPolicyService } from './platform-policies.ts';
import type { ProjectService } from './projects.ts';
import type { OrgLifecycleService } from './org-lifecycle.ts';
import type { ProjectTransferService } from './project-transfer.ts';
import type { ReleaseService } from './releases.ts';
import type { DeploymentService } from './deployments.ts';
import type { UploadService } from './uploads.ts';
import type { NodeService } from './nodes.ts';
import type { AccessService } from './access.ts';
import type { SecretService } from './secrets.ts';
import type { WorkloadService } from './workloads.ts';
import type { DatabaseService } from './databases.ts';
import type { DatabaseStudioService } from './database-studio.ts';
import type { DatabaseBackupVerifier } from './database-backup-verify.ts';
import type { ContainerConsoleService } from './container-console.ts';
import type { CloudShellService } from './cloud-shells.ts';
import type { StorageService } from './storage-instances.ts';
import type { BrokerService } from './brokers.ts';
import type { AiService } from './ai/index.ts';
import type { KubernetesService } from './kubernetes.ts';
import type { EmailService } from './email.ts';
import type { EventService } from './events.ts';
import type { NodeTaskService } from './node-tasks.ts';
import type { JobService } from './jobs.ts';
import type { CronService } from './cron-service.ts';
import type { DiskService } from './disks.ts';
import type { AppVolumeService } from './app-volumes.ts';
import type { ServiceMoveService } from './service-moves.ts';
import type { StorageObjectsService } from './storage-objects.ts';
import type { DomainService } from './domains.ts';
import type { BuildService } from './builds.ts';
import type { PreviewService } from './pr-previews.ts';
import type { PipelineService } from './pipelines.ts';
import type { LogService } from './logs.ts';
import type { LogExplorerService } from './log-explorer.ts';
import type { LogSettingsService } from './log-settings.ts';
import type { LogQuotaService } from './log-quotas.ts';
import type { LogRuleService } from './log-rules.ts';
import type { LogIngestGuard } from './log-ingest-guard.ts';
import type { LogRetentionService } from './log-retention.ts';
import type { LogArchiveService } from './log-archive.ts';
import type { EnvironmentService } from './environments.ts';
import type { DeployRuntimeService } from './deploy-runtime.ts';
import type { OperationService } from './operations/service.ts';
import type { BlueprintService } from './blueprints.ts';
import type { SchedulerService } from './scheduler.ts';
import type { FlowService } from './flows/service.ts';
import type { InboxService } from './inbox/index.ts';
import type { ServiceActionsService } from './service-actions.ts';
import type { BackupTargetService } from './backup-targets.ts';
import type { UpgradeService } from './upgrades.ts';
import type { GithubRunnerService } from './github-runners.ts';
import type { GithubAppService } from './github-app.ts';
import type { GithubImportService } from './github-import.ts';
import type { ForgeService, GitProviders } from './forges/index.ts';
import type { FunctionService } from './functions.ts';
import type { TemplateService } from './templates.ts';
import type { AlertService } from './alerts.ts';
import type { TopologyService } from './topology.ts';
import type { ServiceEndpointService } from './service-endpoints.ts';
import type { DatabasePublicAccessService } from './database-public-access.ts';
import type { DirectUploadService } from './direct-uploads.ts';
import type { NodeCaService } from './node-ca.ts';
import type { ShareService } from './shares.ts';
import type { RegistryCredentialService } from './registry-credentials.ts';
import type { RegistryService } from './registry.ts';
import type { DatabaseReplicaService } from './database-replica-service.ts';
import type { StorageReplicationService } from './storage-replication-service.ts';
import type { IngressHaService } from './ingress-ha.ts';
import type { FailoverService } from './failover-service.ts';
import type { NodeDrillService } from './node-drills.ts';
import type { SchedulingService } from './scheduling-service.ts';
import type { NodeRolloutService } from './node-rollouts.ts';
import type { PlatformRollbackService } from './platform-rollback.ts';
import type { HaVerifyService } from './ha-verify.ts';
import type { NodeLinkService } from './link-service.ts';
import type { NodeResourceHistoryService } from './node-resources.ts';
import type { OverlayMeshService } from './overlay-mesh-service.ts';
import type { ScalingService } from './scaling-service.ts';
import type { ReleaseCommandScheduler } from './release-commands.ts';
import type { RelocationService } from './relocation-service.ts';
import type { ClusterConfigService } from './cluster-config-service.ts';
import type { HaService } from './ha-service.ts';
import type { RegionService } from './region-service.ts';
import type { HaInitService } from './ha-init-service.ts';
import type { HaDoctorService } from './ha-doctor.ts';
import type { FleetDoctorService } from './fleet-doctor.ts';
import type { HaRolesService } from './ha-roles.ts';
import type { HaDrillRunner } from './ha-drill-runner.ts';
import type { TelemetrySpoolGapService } from './telemetry-spool-gaps.ts';
import type { CertificateService, IngressSetService, SteeringService } from './ingress-service.ts';
import type { ControlPlaneService } from './control-plane-service.ts';
import type { DatabaseMemberService } from './database-member-service.ts';
import type { DatabaseFailoverPolicyService } from './database-failover-policy-service.ts';
import type { SloService } from './slo-service.ts';
import type { ExternalProberService } from './external-prober-service.ts';
import type { IamService } from './iam/service.ts';
import type { GovernanceService } from './iam/governance.ts';
import type { AuthPolicyService } from './iam/auth-policy.ts';
import type { PlatformIamService } from './platform-iam.ts';
import type { ServiceAccountService } from './service-accounts.ts';
import type { AccessKeyService } from './access-keys.ts';
import type { FederationTrustService } from './iam/federation.ts';
import type { SigningKeyService } from './iam/keys.ts';
import type { WorkloadIdentityService } from './iam/workload-identity.ts';
import type { TokenService } from './iam/sts.ts';
import type { AccessPolicyService } from './iam/access-policies.ts';
import type { UserPoolService } from './user-pools.ts';
import type { UserPoolEngineService, UserPoolMailer } from './user-pool-engine.ts';
import type { ScimTokenService } from './iam/scim.ts';
import type { ServerErrorService } from './server-errors.ts';
import type { AppErrorService } from './app-errors.ts';
import type { SentryService } from './sentry.ts';
import type { PageOpeningsService } from './page-openings.ts';
import type { UsageAnalyticsService } from './usage-analytics.ts';
import type { WhatsNewService } from './whats-new.ts';
import type { PoolService } from './pools.ts';
import type { NodeEnvService } from './node-env.ts';
import type { NodeDrainService } from './node-drain.ts';

/**
 * Shared dependency object. Service instances are attached after construction (in `createCore`)
 * so the services can call each other without constructor cycles.
 */
export interface CoreContext {
	db: YoalDb;
	sqlite: Database;
	config: CoreConfig;
	objectStore: ObjectStore;
	/**
	 * The arbiter with conditional writes (H21). Null or a store without conditional PUT means no
	 * database lease can be written, so `sync` fails closed. Tests inject a memory store.
	 */
	arbiter: ConditionalStore | null;
	audit: AuditService;
	quota: QuotaService;
	usage: UsageService;
	telemetry?: TelemetryStore;
	/**
	 * The Logs Explorer's ClickHouse store over `yoal.logs` (docs/LOGS.md §4.2). Set only where the
	 * telemetry store is installed; the Explorer uses it while `healthy()`, otherwise lite mode.
	 */
	logStoreClickhouse?: ClickHouseLogStore;
	/** The search-index indexer (docs/LOGS.md §4.2); ticked by the control plane's primary. */
	logIndexer?: LogIndexer;
	/** Prometheus `/metrics` renderer and its settings (docs/METRICS.md). */
	metricsExport: MetricsExporter;
	/** Retention, alert thresholds, ingress, assistant caps and defaults the owner sets in the dashboard. */
	policies: PlatformPolicyService;
	notifiers: Notifier[];
	now(): number;
	/** Organisation lifecycle and status: create, leave, transfer, delete, suspend, purge (docs/ORGANISATIONS.md). */
	orgs: OrgLifecycleService;
	/** Moving a project, with what is attached only to it, to another organisation (O12). */
	projectTransfers: ProjectTransferService;
	projects: ProjectService;
	releases: ReleaseService;
	deployments: DeploymentService;
	uploads: UploadService;
	nodes: NodeService;
	access: AccessService;
	secrets: SecretService;
	workloads: WorkloadService;
	databases: DatabaseService;
	databaseStudio: DatabaseStudioService;
	/** Scheduled backup restore checks (D414). */
	backupVerify: DatabaseBackupVerifier;
	/** Container console: inspect, files and shells (D127). */
	containerConsole: ContainerConsoleService;
	/** Per-person cloud shells with the CLI signed in and a 1 GiB home disk (D236). */
	cloudShells: CloudShellService;
	storage: StorageService;
	/** Managed queue brokers (D111). */
	brokers: BrokerService;
	/** Managed AI models and model servers (docs/AI.md). */
	ai: AiService;
	/** Managed Kubernetes clusters (docs/KUBERNETES.md). */
	kubernetes: KubernetesService;
	/** Email: Yoal's self-hosted SES (docs/EMAIL.md). */
	email: EmailService;
	/** Event notifications into function queues (D122). */
	events: EventService;
	nodeTasks: NodeTaskService;
	/** App cron jobs and one-off commands (plan 09, docs/SCHEDULER.md §Jobs). */
	jobs: JobService;
	/** Cron schedules that call URLs, databases, queues, functions, apps and jobs (docs/CRON.md). */
	cron: CronService;
	storageObjects: StorageObjectsService;
	/** Disks and default storage (docs/STORAGE.md, D169). */
	disks: DiskService;
	/** Disk pools: `yoal-pool` filesystems over several disks (docs/POOLFS.md §7, D268). */
	pools: PoolService;
	/** Dashboard settings for each node's agent.env (node-settings.ts). */
	nodeEnv: NodeEnvService;
	/** Moves database replicas and primaries off draining nodes (D271). */
	nodeDrain: NodeDrainService;
	appVolumes: AppVolumeService;
	moves: ServiceMoveService;
	domains: DomainService;
	builds: BuildService;
	/** Pull request previews (D400–D409). */
	previews: PreviewService;
	/** GitHub-Actions-shaped pipelines (docs/PIPELINES.md). */
	pipelines: PipelineService;
	logs: LogService;
	/** The Logs Explorer: boundaries, lite store, live tail, saved queries (docs/LOGS.md). */
	logExplorer: LogExplorerService;
	/** Logs cost and safety (docs/LOGS.md §10): settings with inheritance, quotas, rules, redaction, retention, archive. */
	logSettings: LogSettingsService;
	logQuotas: LogQuotaService;
	logRules: LogRuleService;
	/** Every append path's rules → quota → redaction step (§10.2–§10.4). */
	logGuard: LogIngestGuard;
	logRetention: LogRetentionService;
	logArchive: LogArchiveService;
	environments: EnvironmentService;
	/** Deploy hooks and the health "Test now" probe (D382, D383). */
	deployRuntime: DeployRuntimeService;
	operations: OperationService;
	/** Blueprint stacks: plan/apply of a declarative file (plan 11). */
	blueprints: BlueprintService;
	scheduler: SchedulerService;
	/** Durable step machines for multi-step changes (docs/FLOWS.md, D163). */
	flows: FlowService;
	/** The notification centre (docs/NOTIFICATIONS.md); sources mirror their work into `inbox.activities`. */
	inbox: InboxService;
	serviceActions: ServiceActionsService;
	backupTargets: BackupTargetService;
	upgrades: UpgradeService;
	githubRunners: GithubRunnerService;
	/** Yoal's GitHub App: installations, tokens, statuses, the App webhook (docs/GITHUB.md). */
	githubApp: GithubAppService;
	/** Deploy from Git: detect and import a repository from any provider (docs/GITHUB.md §9, docs/FORGES.md §7). */
	githubImport: GithubImportService;
	/** GitLab, Gitea and Forgejo connections (docs/FORGES.md). */
	forges: ForgeService;
	/** Routes repository URLs to the GitHub App or a forge connection (docs/FORGES.md §5). */
	git: GitProviders;
	templates: TemplateService;
	/** Metric alert rules (docs/ALERTS.md). */
	alerts: AlertService;
	/** Fleet topology and blast radius (CLUSTERING §3.6, C0). */
	topology: TopologyService;
	/** Cross-node service endpoints (CLUSTERING §4.3, C2). */
	endpoints: ServiceEndpointService;
	/** The per-install CA for endpoint mTLS (HA-PLAN H24). */
	nodeCa: NodeCaService;
	/** Cluster shares (CLUSTERING §5.2, C3). */
	shares: ShareService;
	/** Credentials for external container registries (docs/REGISTRY.md R2). */
	registryCredentials: RegistryCredentialService;
	/** The platform container registry (docs/REGISTRY.md G1). */
	registry: RegistryService;
	/** Managed database replicas (CLUSTERING §9.2, C7). */
	databaseReplicas: DatabaseReplicaService;
	/** Public database access from outside Yoal (docs/DATABASES.md §19, D241). */
	databasePublicAccess: DatabasePublicAccessService;
	/** DNS-only hosts for large uploads (docs/EDGE.md, D521). */
	directUploads: DirectUploadService;
	/** Bucket replication (CLUSTERING §10.2, C9). */
	storageReplication: StorageReplicationService;
	/** Ingress HA status (CLUSTERING §7, C5). */
	ingress: IngressHaService;
	/** The failover controller: lease, replica moves, ingress rotation, database decide (C8). */
	failover: FailoverService;
	/** Node offline drills: take a node off the control plane for a bounded time (D235). */
	nodeDrills: NodeDrillService;
	/** Cluster tunables (CLUSTERING). */
	cluster: ClusterConfigService;
	/** The HA profile and movable platform dependencies (HA-PLAN H27/H28, W12). */
	ha: HaService;
	/** Regions and the region promotion (HA-PLAN H26, W13; Wave 5 lane A). */
	regions: RegionService;
	/** `yoal ha init` (HA-PLAN H27, W14; Wave 5 lane B). */
	haInit: HaInitService;
	/** `yoal ha preflight` and `yoal doctor` (HA-PLAN H27, W14; Wave 5 lane B). */
	haDoctor: HaDoctorService;
	/** One view of fleet health: `GET /api/v1/doctor`, `yoal doctor` (D440). */
	fleetDoctor: FleetDoctorService;
	/** The HA role map and its change detector (D444). */
	haRoles: HaRolesService;
	/** The drill catalogue runner, `yoal ha drill` (HA-PLAN H27, W14; Wave 5 lane B). */
	haDrills: HaDrillRunner;
	/** Bounded telemetry spool gaps reported by agents (HA-PLAN H28, W12). */
	telemetrySpool: TelemetrySpoolGapService;
	/** The nodes that serve the edge payload (HA-PLAN H17). */
	ingressSet: IngressSetService;
	/** Steering drivers (HA-PLAN H18). */
	steering: SteeringService;
	/** Shared certificates (HA-PLAN H20). */
	certificates: CertificateService;
	/** Control-plane standby status and actions (HA-PLAN H21, Wave 3). */
	controlPlane: ControlPlaneService;
	/** Database members, durability and the sync set (HA-PLAN H21–H23, Wave 3). */
	databaseMembers: DatabaseMemberService;
	/** Per-database automatic failover policy and drills (HA-PLAN W11, Wave 4). */
	failoverPolicies: DatabaseFailoverPolicyService;
	/** SLO objects, error budgets and burn alerts (HA-PLAN W15, Wave 4). */
	slos: SloService;
	/** The external prober's report sink (HA-PLAN W15, Wave 4). */
	externalProber: ExternalProberService;
	/** Fleet scheduling: utilisation, rebalance and workload moves (CLUSTERING §3.10). */
	scheduling: SchedulingService;
	/** Fleet node updates in waves (CLUSTERING §3.11, D217). */
	nodeRollouts: NodeRolloutService;
	/** One-click platform rollback through the control node's agent (D450). */
	platformRollbacks: PlatformRollbackService;
	/** HA post-apply smoke test and revert (D451). */
	haVerify: HaVerifyService;
	/** Measured links between nodes: passive samples and link tests (CLUSTERING §4.6). */
	links: NodeLinkService;
	/** Server resource history from heartbeat stats (D518). */
	nodeResources: NodeResourceHistoryService;
	/** Mesh mode's direct node pairs (CLUSTERING §4.7, D240). */
	overlayMesh: OverlayMeshService;
	/** Horizontal scaling per app: copies, autoscaling policy, usage and history (SCALING.md). */
	scaling: ScalingService;
	/** Release commands: the run lease on a release id (HA-PLAN H25, I16). */
	releaseCommands: ReleaseCommandScheduler;
	/** Moving an app together with its app volumes (SCALING §7). */
	relocations: RelocationService;
	/** Identity and access management: bindings, roles, groups and the decision cache (IAM.md I1). */
	iam: IamService;
	/** Guardrails and just-in-time access (IAM.md I11/I22, §9.2–§9.4). */
	governance: GovernanceService;
	/** Per-organisation sign-in policy (IAM.md I21, §8.5). */
	authPolicy: AuthPolicyService;
	/** The control plane's own error tracker (docs/SERVER-ERRORS.md). */
	serverErrors: ServerErrorService;
	/** The app-facing error tracker (docs/APP-ERRORS.md). */
	appErrors: AppErrorService;
	/** Optional Sentry forwarding for the errors above (docs/SERVER-ERRORS.md §6). */
	sentry: SentryService;
	/** Opt-in anonymous usage pings (docs/USAGE-ANALYTICS.md, D211). */
	usageAnalytics: UsageAnalyticsService;
	/** Which dashboard pages get opened, as daily totals (D527). */
	pageOpenings: PageOpeningsService;
	/** Post-update onboarding for platform admins (docs/WHATS-NEW.md, D212). */
	whatsNew: WhatsNewService;
	/** Platform roles and bindings at `{ type: 'platform' }` (IAM.md I24, D129). */
	platformIam: PlatformIamService;
	/** Service accounts: org-owned machine principals (`sa_…`, IAM.md I13). */
	serviceAccounts: ServiceAccountService;
	/** Org-bound access keys and their verification (IAM.md I14). */
	accessKeys: AccessKeyService;
	/** Federation trusts that map an OIDC issuer to a service account (IAM.md I17). */
	federation: FederationTrustService;
	/** The platform signing-key ring: one issuer and one JWKS for every token (IAM.md I15). */
	signingKeys: SigningKeyService;
	/** Per-workload service accounts and tokens (IAM.md I18, §7.4). */
	workloadIdentity: WorkloadIdentityService;
	/** RFC 8693 token exchange against federation trusts (IAM.md I16–I17). */
	sts: TokenService;
	/** Yoal Access policies: identity-aware proxy rules for content hosts (IAM.md I25). */
	accessPolicies: AccessPolicyService;
	/** Managed user pools: OIDC clients and discovery for tenant apps (IAM.md I26–I29). */
	userPools: UserPoolService;
	/** Native email/password user-pool engine: users, sessions and the OIDC code flow (I27). */
	userPoolEngine: UserPoolEngineService;
	/**
	 * Where a pool's transactional mail (verification, magic link, reset, invite) leaves the
	 * platform. Wired in `createCore`; tests replace it with a capture hook.
	 */
	userPoolMail?: UserPoolMailer;
	/** SCIM bearer tokens and directory reconciliation (IAM.md I20). */
	scim: ScimTokenService;
	/** Functions: Workers-compatible workloads on workerd (D110). */
	functions: FunctionService;
}
