import * as z from 'zod';
import { ingressSettingsSchema, steeringDriverKinds } from './ingress.ts';
import { nodeRolloutOptionsSchema } from './node-rollout.ts';
import type { FeatureName } from './features.ts';
import { overlayModes } from './overlay.ts';
import { replicaSpreads } from './replica.ts';

/**
 * Cluster configuration (docs/CLUSTERING.md).
 *
 * One `settings` row holds the tunables the clustering phases read: overlay addressing, endpoint
 * ports, replica limits, control-plane lease timing, failover policy and storage replication.
 * Every field has a default, so a missing or stale row keeps the documented behaviour.
 */
export const CLUSTER_CONFIG_KEY = 'cluster_config';

const int = (min: number, max: number) => z.number().int().min(min).max(max);

const overlay = z.object({
	/** Per-install overlay CIDR; the first /24 is reserved for gateways. */
	cidr: z.string().trim().regex(/^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/).default('10.47.0.0/22'),
	mtu: int(1280, 1420).default(1420),
	listenPort: int(1, 65_535).default(51_820),
	keepaliveSeconds: int(0, 65_535).default(25),
	/** `hub` (§4.1) or `mesh`: direct node-to-node paths through NAT, hubs as the relay (§4.7, D240). */
	mode: z.enum(overlayModes).default('hub'),
});

const endpoints = z.object({
	portMin: int(10_000, 60_000).default(21_000),
	portMax: int(10_001, 61_000).default(21_999),
});

const replicas = z.object({
	max: int(1, 20).default(20),
	spread: z.enum(replicaSpreads).default('node'),
	/** Caddy's active health-check interval across a replica set's upstreams. */
	healthIntervalSeconds: int(1, 300).default(5),
	/** Seconds since a node's last heartbeat before its replica copies are re-placed (§8.3). */
	failoverGraceSeconds: int(0, 3_600).default(120),
});

const database = z.object({
	maxReplicas: int(0, 5).default(2),
	/** A replica further behind than either limit is never picked for promotion (§9.3). */
	maxLagBytes: int(0, 10_000_000_000).default(67_108_864),
	maxLagSeconds: int(0, 86_400).default(60),
});

const storage = z.object({
	maxTargets: int(0, 5).default(2),
	syncIntervalMinutes: int(1, 1_440).default(15),
});

/**
 * The failover controller's lease (§6.3): only the holder acts, it renews every `renewSeconds`
 * (the controller's tick), and a holder that stops renewing loses it after `leaseTtlSeconds`.
 * Standby promotion of the control plane itself is C6 and has no setting yet.
 */
const controlPlane = z.object({
	leaseTtlSeconds: int(5, 300).default(30),
	renewSeconds: int(1, 60).default(5),
});

/**
 * Automatic failover (§8.3, §11). Off by default: a lost node is reported, not acted on. A manual
 * drain moves replica copies whether or not this is on.
 */
const failover = z.object({
	enabled: z.boolean().default(false),
	/** Seconds since a node's last heartbeat before it counts as lost for ingress and databases. */
	graceSeconds: int(0, 3_600).default(120),
	/** Fleet-wide cap on automatic actions per minute. */
	maxPerMinute: int(1, 60).default(6),
});

/**
 * How the fleet's capacity is used (docs/CLUSTERING.md §3.10, D214). Placement is still decided by
 * the control plane and recorded; these settings shape the choice and let it be revisited.
 */
export const packingStrategies = ['spread', 'pack'] as const;
export type PackingStrategy = (typeof packingStrategies)[number];
const scheduling = z.object({
	/** `spread` picks the emptiest node (headroom everywhere); `pack` fills nodes before opening the next. */
	strategy: z.enum(packingStrategies).default('spread'),
	/**
	 * Admission ceiling as a percentage of each node's workload memory budget. Above 100 the fleet
	 * admits more reservations than the slice holds, on the bet that apps rarely use their limit at
	 * once; the slice's own limit still protects the host.
	 */
	memoryOvercommitPercent: int(100, 300).default(100),
	/** The same for a node's CPU budget. CPU is compressible, so this is the safer one to raise. */
	cpuOvercommitPercent: int(100, 800).default(100),
	/** Move workloads on the controller's own initiative when the fleet drifts out of balance. */
	autoRebalance: z.boolean().default(false),
	/** Gap between the fullest and emptiest node, in points of memory reserved, that counts as drift. */
	rebalanceThresholdPercent: int(5, 90).default(25),
	/** Minutes between automatic moves; one move per interval keeps the fleet calm. */
	rebalanceIntervalMinutes: int(1, 1_440).default(10),
	/** Moves a single manual Rebalance may apply. */
	maxMovesPerRebalance: int(1, 50).default(5),
	/** Re-place single-copy HTTP apps off a lost node when failover is enabled (§8.3). */
	failoverSingleCopies: z.boolean().default(true),
	/** Update a set of copies one at a time on deploy, waiting for each to be healthy (SCALING §4). */
	rollingDeploys: z.boolean().default(true),
	/** Seconds a copy may take to come up on a new release before the rollout pauses. */
	rolloutTimeoutSeconds: int(30, 3_600).default(300),
	/** Seconds between autoscaler evaluations. */
	autoscaleIntervalSeconds: int(10, 600).default(30),
	/**
	 * Deploy a single-copy HTTP app through a temporary second copy on another node, so the app
	 * keeps serving while its own copy restarts (SCALING §4). Needs a second node with room.
	 */
	surgeDeploys: z.boolean().default(true),
	/** Put the previous release back when a rollout fails, instead of pausing for a person. */
	autoRollback: z.boolean().default(true),
	/**
	 * A node whose host memory is this full takes no new copies while another node can, whatever
	 * its reservations say. It matters most with overcommit, where reservations stop being a promise.
	 */
	memoryPressurePercent: int(50, 100).default(90),
	/**
	 * Give single-copy workers a run lease: a node that loses the control plane for
	 * `runLeaseSeconds` stops them, which is what makes it safe to start them elsewhere (§8.4).
	 * Off by default, because it also stops them when the control plane itself is down that long.
	 */
	workerRunLeases: z.boolean().default(false),
	runLeaseSeconds: int(20, 600).default(60),
});

/**
 * Fleet node updates (docs/CLUSTERING.md §3.11, D217): the defaults a manual rollout starts from,
 * and whether the control plane rolls the fleet forward on its own after it updates itself.
 */
const updates = nodeRolloutOptionsSchema.extend({
	/** Start a rollout with these options once the control plane runs a release the nodes lack. */
	autoRollout: z.boolean().default(false),
});

/**
 * Traffic steering (HA-PLAN H18, W8). `direct` is today: Yoal writes nothing and a person moves the
 * record. Any other driver only acts while the `STEERING` flag is on, so setting one here is inert
 * until the operator enables it. `stacked` is for the R1 shape (for example `external-lb` inside a
 * region and `dns-failover` between regions, HA-PLAN H18/W13).
 */
const steering = z.object({
	driver: z.enum(steeringDriverKinds).default('direct'),
	stacked: z.array(z.enum(steeringDriverKinds)).max(4).default([]),
});

/**
 * The install's HA profile and three-plane configuration (HA-PLAN H27/W12; HA-PLANES H29–H34).
 *
 * HA is split into three distinct planes ordered by availability priority:
 * - `workloads` (`single | ha | ha-dr`): apps, ingress set, steering, certs, databases, backups.
 * - `agent` (`standard | ha`): node runtime resilience, capabilities, clocks, telemetry spool,
 *   and (when armed per database) autonomous database failover.
 * - `controlPlane` (`single | ha`): optional warm standby (`CONTROL_STANDBY`). `single` is a
 *   first-class, supported default inside an HA fleet.
 *
 * `profile` is kept in sync with `planes.workloads` for backwards compatibility with scripts,
 * blueprints and older clients.
 */
export const haProfiles = ['single', 'ha', 'ha-dr'] as const;
export type HaProfile = (typeof haProfiles)[number];

export const haPlaneNames = ['workloads', 'agent', 'controlPlane'] as const;
export type HaPlaneName = (typeof haPlaneNames)[number];

export const workloadsHaModes = ['single', 'ha', 'ha-dr'] as const;
export type WorkloadsHaMode = (typeof workloadsHaModes)[number];

export const agentHaModes = ['standard', 'ha'] as const;
export type AgentHaMode = (typeof agentHaModes)[number];

export const controlPlaneHaModes = ['single', 'ha'] as const;
export type ControlPlaneHaMode = (typeof controlPlaneHaModes)[number];

export const haPlanesSchema = z.object({
	workloads: z.enum(workloadsHaModes).default('single'),
	agent: z.enum(agentHaModes).default('standard'),
	controlPlane: z.enum(controlPlaneHaModes).default('single'),
});
export type HaPlanes = z.infer<typeof haPlanesSchema>;

export const haPlanesUpdateSchema = z
	.object({
		workloads: z.enum(workloadsHaModes).optional(),
		agent: z.enum(agentHaModes).optional(),
		controlPlane: z.enum(controlPlaneHaModes).optional(),
	})
	.strict();
export type HaPlanesUpdate = z.infer<typeof haPlanesUpdateSchema>;

export const DEFAULT_HA_PLANES: Readonly<HaPlanes> = Object.freeze({
	workloads: 'single',
	agent: 'standard',
	controlPlane: 'single',
});

/** Derive the legacy `ha.profile` from `planes` (workloads plane is the user-facing HA profile). */
export function profileFromHaPlanes(planes: Pick<HaPlanes, 'workloads'>): HaProfile {
	return planes.workloads === 'ha-dr' ? 'ha-dr' : planes.workloads === 'ha' ? 'ha' : 'single';
}

/**
 * Resolve `planes` from a stored `ha` section, migrating rows written before three-plane HA
 * cleanly: `ha` / `ha-dr` imply `workloads` + `agent` HA, while `controlPlane` is `ha` only when
 * explicitly stored or when `CONTROL_STANDBY` is already running.
 */
export function resolveHaPlanes(
	ha: { profile?: HaProfile; planes?: Partial<HaPlanes> | null } | null | undefined,
	options: { controlStandby?: boolean } = {},
): HaPlanes {
	const profile = ha?.profile ?? 'single';
	const fallback: HaPlanes =
		profile === 'single'
			? { workloads: 'single', agent: 'standard', controlPlane: options.controlStandby ? 'ha' : 'single' }
			: { workloads: profile, agent: 'ha', controlPlane: options.controlStandby ? 'ha' : 'single' };
	if (!ha?.planes) return fallback;
	return {
		workloads: ha.planes.workloads ?? fallback.workloads,
		agent: ha.planes.agent ?? fallback.agent,
		controlPlane: ha.planes.controlPlane ?? fallback.controlPlane,
	};
}

const haAppliedSettingSchema = z.object({
	path: z.string().min(1).max(100),
	previous: z.union([z.string().max(100), z.number(), z.boolean(), z.array(z.string().max(100)).max(8)]),
});

/**
 * What `yoal ha init` itself set (HA Wave 5), so `--profile single` reverses exactly that: the flags
 * the applied profile turns on, and each cluster setting it changed with the value it had before
 * the first profile. A setting the operator had already set (say `failover.enabled`) is not listed,
 * so `single` never touches it. Written only by `ha init`'s apply, in the same
 * `ClusterConfigService.update` as `profile`; `single` clears it. Null on every install that never
 * ran `ha init`.
 */
export const haProfileAppliedSchema = z.object({
	profile: z.enum(['ha', 'ha-dr']),
	flags: z.array(z.string().min(1).max(64)).max(32),
	settings: z.array(haAppliedSettingSchema).max(32),
});
export type HaProfileApplied = z.infer<typeof haProfileAppliedSchema>;

/** Per-plane reversal ledger (HA-PLANES H34), so disabling one plane never reverts another. */
export const haPlaneAppliedSchema = z.object({
	mode: z.enum(['ha', 'ha-dr']),
	flags: z.array(z.string().min(1).max(64)).max(32),
	settings: z.array(haAppliedSettingSchema).max(32),
});
export type HaPlaneApplied = z.infer<typeof haPlaneAppliedSchema>;

export const haAppliedByPlaneSchema = z.object({
	workloads: haPlaneAppliedSchema.nullable().optional(),
	agent: haPlaneAppliedSchema.nullable().optional(),
	controlPlane: haPlaneAppliedSchema.nullable().optional(),
});
export type HaAppliedByPlane = z.infer<typeof haAppliedByPlaneSchema>;

/**
 * HA mode (D519): one install-wide switch for everything high availability adds to the dashboard,
 * the API, alerts and the fleet doctor. Off, a single-host install sees no HA pages, cards, checks
 * or alerts; on, every HA surface is back. It hides and refuses, it never deletes: HA rows, flags
 * and settings are kept, so turning it on again restores them as they were.
 *
 * The switch cannot hide HA that is running. `ClusterConfigService` reports it on (and refuses to
 * turn it off) while any of these is in force, with each one named:
 * - a feature flag in `HA_MODE_FLAGS` (env-only, so it forces the mode on until the line goes);
 * - an HA profile or plane other than single/standard;
 * - a steering driver other than `direct`, or automatic failover;
 * - a database armed for automatic failover or synchronous durability.
 */
export const HA_MODE_FLAGS = [
	'INGRESS_SET',
	'SHARED_CERTIFICATES',
	'CONTROL_STANDBY',
	'SYNC_REPLICA',
	'DB_AUTO_PROMOTE',
	'PITR_REWIND',
	'STEERING',
	'REGIONS',
	'AGENT_DATAPLANE',
	'SLO_OBJECTS',
	'EXTERNAL_PROBER',
] as const satisfies readonly FeatureName[];

/** Something that keeps HA mode on: shown on System → Server networking next to the switch. */
export interface HaModeHold {
	/** `flag:INGRESS_SET`, `profile`, `steering`, `failover`, `database:<name>`. */
	id: string;
	/** What is in force, in words. */
	title: string;
	/** How to stop it, so the switch can go off. */
	fix: string;
}

/** HA mode as surfaces read it: the stored choice, what it resolves to, and what holds it on. */
export interface HaModeView {
	/** The effective mode: every gate reads this. */
	enabled: boolean;
	/** What the operator chose; null on an install that never chose (then derived, see `get`). */
	chosen: boolean | null;
	/** Non-empty means HA is running here, so the mode is on; turning it off turns each of these off. */
	holds: HaModeHold[];
}

/** What turning HA mode off did (`ClusterConfigService.turnHaModeOff`). */
export interface HaModeOffResult {
	/** `HA_MODE_FLAGS` still on in the running control plane: the caller removes them from yoal.env and restarts. */
	flags: FeatureName[];
	/** Holds that could not be turned off here (a database refused), each with its own fix. */
	left: HaModeHold[];
	/** Things done that need a hand at a provider (a steering driver's VIP, DNS records, pool). */
	notes: string[];
}

const ha = z.object({
	/** HA mode (D519). The service resolves an unset value; see `HA_MODE_FLAGS`. */
	enabled: z.boolean().default(false),
	profile: z.enum(haProfiles).default('single'),
	planes: haPlanesSchema.default({ ...DEFAULT_HA_PLANES }),
	applied: haProfileAppliedSchema.nullable().default(null),
	appliedByPlane: haAppliedByPlaneSchema.default({}),
});

export const clusterConfigSchema = z.object({
	overlay,
	endpoints,
	replicas,
	database,
	storage,
	controlPlane,
	failover,
	scheduling,
	updates,
	ingress: ingressSettingsSchema,
	steering,
	ha,
});
export type ClusterConfig = z.infer<typeof clusterConfigSchema>;

/**
 * Keys earlier releases accepted that no code reads (HA-PLAN F6). They are not part of the
 * configuration any more, so they are not stored or shown. An update may still carry one at its
 * old default, which is what the platform does anyway, so a saved JSON document keeps saving; any
 * other value is refused with the reason, rather than stored and silently ignored. A workstream
 * that wires one moves it back into its section.
 */
export const UNWIRED_CLUSTER_KEYS = [
	{ section: 'overlay', key: 'maxHubs', inert: 4, reason: 'the hub count is not configurable yet (CLUSTERING C1)' },
	{ section: 'endpoints', key: 'requireMtls', inert: true, reason: 'service endpoints always require mTLS' },
	{
		section: 'endpoints',
		key: 'forwarder',
		inert: 'auto',
		reason: "endpoints always use the agent's forwarder until spike S10 settles caddy-l4 (HA-PLAN W4)",
	},
	{ section: 'database', key: 'defaultMode', inert: 'async', reason: 'synchronous replication is not built (HA-PLAN W10)' },
	{ section: 'shares', key: 'mountRoot', inert: '/run/yoal-shares', reason: 'shares always mount under /mnt/yoal-shares' },
] as const;

const unwired = (section: string) =>
	Object.fromEntries(
		UNWIRED_CLUSTER_KEYS.filter((item) => item.section === section).map((item) => [item.key, z.unknown().optional()]),
	);

const sectionUpdates = {
	overlay: overlay.partial().extend(unwired('overlay')).optional(),
	endpoints: endpoints.partial().extend(unwired('endpoints')).optional(),
	replicas: replicas.partial().optional(),
	database: database.partial().extend(unwired('database')).optional(),
	storage: storage.partial().optional(),
	controlPlane: controlPlane.partial().optional(),
	failover: failover.partial().optional(),
	scheduling: scheduling.partial().optional(),
	updates: updates.partial().optional(),
	ingress: ingressSettingsSchema.partial().optional(),
	steering: steering.partial().optional(),
	ha: z
		.object({
			enabled: z.boolean().optional(),
			profile: z.enum(haProfiles).optional(),
			planes: haPlanesUpdateSchema.optional(),
			applied: haProfileAppliedSchema.nullable().optional(),
			appliedByPlane: haAppliedByPlaneSchema.optional(),
		})
		.optional(),
	/** Only ever held `mountRoot`; kept so an older saved document still parses. */
	shares: z.object(unwired('shares')).optional(),
};

export const clusterConfigUpdateSchema = z
	.object(sectionUpdates)
	.strict()
	.superRefine((value, ctx) => {
		for (const item of UNWIRED_CLUSTER_KEYS) {
			const section = (value as Record<string, Record<string, unknown> | undefined>)[item.section];
			if (!section || !(item.key in section) || section[item.key] === undefined) continue;
			if (section[item.key] === item.inert) continue;
			ctx.addIssue({
				code: 'custom',
				path: [item.section, item.key],
				message: `${item.section}.${item.key} cannot be changed: ${item.reason}.`,
			});
		}
	});
export type ClusterConfigUpdate = z.infer<typeof clusterConfigUpdateSchema>;
