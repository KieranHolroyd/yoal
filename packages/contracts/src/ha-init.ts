import * as z from 'zod';
import {
	DEFAULT_HA_PLANES,
	haPlaneNames,
	haPlanesUpdateSchema,
	haProfiles,
	profileFromHaPlanes,
	type ClusterConfigUpdate,
	type HaAppliedByPlane,
	type HaPlaneApplied,
	type HaPlaneName,
	type HaPlanes,
	type HaPlanesUpdate,
	type HaProfile,
	type HaProfileApplied,
} from './cluster-config.ts';
import { FEATURE_FLAGS, featureEnvKey, type FeatureName } from './features.ts';
import {
	HA_PLANE_REQUIRED_CHECKS,
	haPreflightReportSchema,
	requiredChecksForPlanes,
	type HaCheckId,
} from './ha-check.ts';
import { steeringDriverKinds, type SteeringDriverKind } from './ingress.ts';
import { REGIONS_DOWNGRADE_NOTE, nodeRegionSchema } from './region.ts';

/**
 * Three-plane `yoal ha init` (HA-PLAN H27, §8, W14; HA-PLANES H29–H35).
 *
 * HA is split into three independent planes:
 * - `workloads` (`single | ha | ha-dr`): apps, ingress set, steering, certs, databases, backups.
 * - `agent` (`standard | ha`): node runtime resilience, capabilities, clocks and telemetry spool.
 * - `controlPlane` (`single | ha`): optional warm standby (`CONTROL_STANDBY`). `single` is the
 *   default even inside an HA fleet.
 *
 * `haInitPlanesPlan` (and its legacy wrapper `haInitPlan`) are pure and deterministic: equal inputs
 * always give the same plan, byte for byte. Feature flags remain env-only (`YOAL_FEATURE_*` in
 * `yoal.env`); `ha init` never writes a flag directly, while Platform → High availability (D257)
 * and `yoal ha init --yes` (`POST /api/v1/ha/apply-flags`, D301) queue them through the
 * Platform → Environment → Switches helper.
 */

// ------------------------------------------------------------------ questions

export const haInitQuestionIds = ['steering', 'certificates', 'standbyRegion'] as const;
export type HaInitQuestionId = (typeof haInitQuestionIds)[number];

/** `shared`: one ACME issuance distributed to every ingress (H20). `per-node`: today's behaviour. */
export const haCertificateSources = ['shared', 'per-node'] as const;
export type HaCertificateSource = (typeof haCertificateSources)[number];

/** Steering drivers `ha init` offers: every driver except `direct`, which is no steering at all. */
export const haInitSteeringDrivers = steeringDriverKinds.filter((kind) => kind !== 'direct') as Exclude<SteeringDriverKind, 'direct'>[];

export const haInitAnswersSchema = z
	.object({
		steering: z.enum(steeringDriverKinds).exclude(['direct']).optional(),
		certificates: z.enum(haCertificateSources).optional(),
		/** `ha-dr` only. */
		standbyRegion: nodeRegionSchema.optional(),
	})
	.strict();
export type HaInitAnswers = z.infer<typeof haInitAnswersSchema>;

/** The cluster settings the Workloads plane manages, in the order they are recorded and shown. */
export const HA_INIT_SETTINGS = ['steering.driver', 'steering.stacked', 'failover.enabled', 'replicas.spread'] as const;
export type HaInitSettingPath = (typeof HA_INIT_SETTINGS)[number];
type SettingValue = string | number | boolean | readonly string[];

/** Registry defaults of the managed settings, used when a fact is missing. */
const SETTING_DEFAULTS: Readonly<Record<HaInitSettingPath, SettingValue>> = {
	'steering.driver': 'direct',
	'steering.stacked': [],
	'failover.enabled': false,
	'replicas.spread': 'node',
};

/** Facts the plan depends on. The caller reads them; the plan never does I/O. */
export interface HaInitFacts {
	/** Regions other than the control plane's that have an online data node. */
	otherRegions?: readonly string[];
	/** The live values of the managed settings (`ClusterConfigService.get()`); a missing one is its default. */
	settings?: Partial<Record<HaInitSettingPath, SettingValue>>;
	/** `cluster_config.ha.applied`: legacy reversal ledger, or null. */
	applied?: HaProfileApplied | null;
	/** `cluster_config.ha.appliedByPlane`: per-plane reversal ledger (H34). */
	appliedByPlane?: HaAppliedByPlane | null;
	/** Current running plane modes (`cluster_config.ha.planes`). */
	currentPlanes?: HaPlanes;
	/** Explicit planes targeted by this request; defaults to all planes when omitted. */
	targetedPlanes?: readonly HaPlaneName[];
}

export interface HaInitQuestion {
	id: HaInitQuestionId;
	prompt: string;
	options: readonly string[];
	/** The default the plan uses when the question is not answered; null when there is none. */
	default: string | null;
	/** What the plan uses: the answer, else the default. Null means the question still needs an answer. */
	value: string | null;
}

// ------------------------------------------------------------------ flags and settings

/** Flags owned by the Workloads plane (`ha` and `ha-dr`). */
export const HA_WORKLOADS_FLAGS = [
	'ENDPOINTS_GATEWAY',
	'RELEASE_PHASE',
	'INGRESS_SET',
	'SHARED_CERTIFICATES',
	'STEERING',
	'SYNC_REPLICA',
	'PITR_REWIND',
	'REGIONS',
] as const satisfies readonly FeatureName[];

/** Flags owned by the Agent plane (`AGENT_DATAPLANE`; `DB_AUTO_PROMOTE` is per-DB opt-in). */
export const HA_AGENT_FLAGS = ['AGENT_DATAPLANE'] as const satisfies readonly FeatureName[];

/** Flags owned by the Control Plane (`controlPlane: ha`). */
export const HA_CONTROL_PLANE_FLAGS = ['CONTROL_STANDBY'] as const satisfies readonly FeatureName[];

/** Every flag any plane can turn on, in the order env lines are printed. */
export const HA_INIT_FLAGS = [
	...HA_WORKLOADS_FLAGS,
	...HA_AGENT_FLAGS,
	...HA_CONTROL_PLANE_FLAGS,
] as const satisfies readonly FeatureName[];

export interface HaInitFlagChange {
	name: FeatureName;
	value: boolean;
	/** Owning plane of this flag change (HA-PLANES H34). */
	plane: HaPlaneName;
	/** The exact `yoal.env` line. */
	env: string;
}

/** One cluster setting the plan writes, for display; `cluster` is the patch itself. */
export interface HaInitSettingChange {
	path: string;
	value: SettingValue;
}

export interface HaInitPlan {
	/** Legacy profile derived from `planes.workloads`. */
	profile: HaProfile;
	/** Target state across all three planes (HA-PLANES H34). */
	planes: HaPlanes;
	/** Planes explicitly targeted by this plan. */
	targetedPlanes: HaPlaneName[];
	/** Planes moving back to `single`/`standard` in this plan. */
	turningOff: HaPlaneName[];
	questions: HaInitQuestion[];
	/** Questions without an answer or a default; `apply` refuses while any remain. */
	unanswered: HaInitQuestionId[];
	/** The flags this plan turns on or off; no other flag is touched. */
	flags: HaInitFlagChange[];
	/** The one patch `apply` passes to `ClusterConfigService.update`. */
	cluster: ClusterConfigUpdate;
	settings: HaInitSettingChange[];
	/**
	 * `ha-dr` only: the region the `regions` check verifies has an online data node, and the default
	 * standby region offered when a database is given one. Not a cluster setting; null otherwise.
	 */
	standbyRegion: string | null;
	/** Checks that must be `pass` or `warn` before `apply` changes anything. */
	preflight: readonly HaCheckId[];
	/** The `yoal.env` lines for `flags`, then the restart; the only way `ha init` turns a flag on. */
	envLines: string[];
	/** Things the operator must know before applying (rollback limits, a missing record). */
	notes: string[];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const FLAG_OWNER: Readonly<Record<string, HaPlaneName>> = Object.freeze({
	...Object.fromEntries(HA_WORKLOADS_FLAGS.map((name) => [name, 'workloads' as const])),
	...Object.fromEntries(HA_AGENT_FLAGS.map((name) => [name, 'agent' as const])),
	...Object.fromEntries(HA_CONTROL_PLANE_FLAGS.map((name) => [name, 'controlPlane' as const])),
	DB_AUTO_PROMOTE: 'agent',
});

/** Resolve a legacy `profile` and/or explicit `planes` request against the install's current planes. */
export function resolveHaInitTarget(
	input: { profile?: HaProfile; planes?: HaPlanesUpdate },
	current: HaPlanes = DEFAULT_HA_PLANES,
): { planes: HaPlanes; targetedPlanes: HaPlaneName[] } {
	if (input.planes && Object.keys(input.planes).length > 0) {
		const targetedPlanes = haPlaneNames.filter((plane) => input.planes![plane] !== undefined);
		return {
			planes: {
				workloads: input.planes.workloads ?? current.workloads,
				agent: input.planes.agent ?? current.agent,
				controlPlane: input.planes.controlPlane ?? current.controlPlane,
			},
			targetedPlanes,
		};
	}
	const profile = input.profile ?? 'ha';
	if (!haProfiles.includes(profile)) throw new Error(`Unknown HA profile "${profile}".`);
	if (profile === 'single')
		return {
			planes: { workloads: 'single', agent: 'standard', controlPlane: 'single' },
			targetedPlanes: [...haPlaneNames],
		};
	// Legacy `--profile ha|ha-dr` enables Workloads HA + Agent HA and preserves Control Plane mode
	// (`single` by default on a new fleet; `ha` stays `ha` if already enabled).
	return {
		planes: {
			workloads: profile,
			agent: 'ha',
			controlPlane: current.controlPlane,
		},
		targetedPlanes: ['workloads', 'agent'],
	};
}

/**
 * Pure, deterministic three-plane HA plan (HA-PLANES H34).
 *
 * Only `targetedPlanes` (default: all planes that differ from `currentPlanes`, or all three when
 * none differ) generate questions, flag changes and setting changes.
 */
export function haInitPlanesPlan(
	target: HaPlanes,
	answers: HaInitAnswers = {},
	facts: HaInitFacts = {},
): HaInitPlan {
	const current = facts.currentPlanes ?? DEFAULT_HA_PLANES;
	const targeted: HaPlaneName[] = facts.targetedPlanes?.length
		? [...facts.targetedPlanes]
		: [...haPlaneNames];
	const includes = (plane: HaPlaneName) => targeted.includes(plane);

	const turningOff: HaPlaneName[] = [];
	if (includes('workloads') && target.workloads === 'single' && (current.workloads !== 'single' || Boolean(facts.appliedByPlane?.workloads ?? facts.applied)))
		turningOff.push('workloads');
	if (includes('agent') && target.agent === 'standard' && (current.agent !== 'standard' || Boolean(facts.appliedByPlane?.agent)))
		turningOff.push('agent');
	if (
		includes('controlPlane') &&
		target.controlPlane === 'single' &&
		(current.controlPlane !== 'single' || Boolean(facts.appliedByPlane?.controlPlane ?? facts.applied?.flags.includes('CONTROL_STANDBY')))
	)
		turningOff.push('controlPlane');

	const questions: HaInitQuestion[] = [];
	const ask = (question: Omit<HaInitQuestion, 'value'>, answer: string | undefined) => {
		const value = answer ?? question.default;
		questions.push({ ...question, value });
		return value;
	};

	const flags: HaInitFlagChange[] = [];
	const notes: string[] = [];
	let standbyRegion: string | null = null;
	const cluster: Record<string, Record<string, unknown>> = {};
	const nextAppliedByPlane: HaAppliedByPlane = { ...(facts.appliedByPlane ?? {}) };

	// ---- Workloads plane ----
	const workloadApplied = facts.appliedByPlane?.workloads ?? legacyPlaneApplied(facts.applied ?? null, 'workloads');
	if (includes('workloads')) {
		if (target.workloads === 'single') {
			if (workloadApplied) {
				for (const name of workloadApplied.flags)
					if (name in FEATURE_FLAGS) flags.push(flagChange(name as FeatureName, false, 'workloads'));
				for (const { path, previous } of workloadApplied.settings) {
					const [section, key] = path.split('.') as [string, string];
					cluster[section] = { ...(cluster[section] ?? {}), [key]: previous };
				}
			} else if (current.workloads !== 'single' && !facts.applied) {
				notes.push(
					'There is no record of what ha init set on this install, so only the plane mode changes. Check the YOAL_FEATURE_* lines and cluster settings by hand.',
				);
			}
			nextAppliedByPlane.workloads = null;
		} else {
			const steering = ask(
				{ id: 'steering', prompt: 'How does traffic reach the ingress nodes?', options: haInitSteeringDrivers, default: 'external-lb' },
				answers.steering,
			) as Exclude<SteeringDriverKind, 'direct'>;
			const certificates = ask(
				{ id: 'certificates', prompt: 'Where do ingress certificates come from?', options: haCertificateSources, default: 'shared' },
				answers.certificates,
			) as HaCertificateSource;
			if (target.workloads === 'ha-dr') {
				const regions = [...(facts.otherRegions ?? [])].sort();
				standbyRegion = ask(
					{
						id: 'standbyRegion',
						prompt: 'Which region holds the standby (async replicas, manual promotion)?',
						options: regions,
						default: regions.length === 1 ? regions[0]! : null,
					},
					answers.standbyRegion,
				);
				notes.push(REGIONS_DOWNGRADE_NOTE);
			}
			const onFlags = HA_WORKLOADS_FLAGS.filter(
				(name) => (name !== 'REGIONS' || target.workloads === 'ha-dr') && (name !== 'SHARED_CERTIFICATES' || certificates === 'shared'),
			);
			for (const name of onFlags) flags.push(flagChange(name, true, 'workloads'));
			const desired: Record<HaInitSettingPath, SettingValue> = {
				'steering.driver': steering,
				'steering.stacked': target.workloads === 'ha-dr' && steering !== 'dns-failover' ? ['dns-failover'] : [],
				'failover.enabled': true,
				'replicas.spread': 'zone',
			};
			const recorded: HaPlaneApplied['settings'] = [];
			for (const path of HA_INIT_SETTINGS) {
				const earlier = workloadApplied?.settings.find((item) => item.path === path);
				if (earlier) {
					recorded.push(earlier);
					continue;
				}
				const live = facts.settings?.[path] ?? SETTING_DEFAULTS[path];
				if (!same(live, desired[path])) recorded.push({ path, previous: live as HaPlaneApplied['settings'][number]['previous'] });
			}
			cluster.steering = { driver: steering, stacked: desired['steering.stacked'] as SteeringDriverKind[] };
			cluster.failover = { enabled: true };
			cluster.replicas = { spread: 'zone' };
			nextAppliedByPlane.workloads = { mode: target.workloads, flags: [...onFlags], settings: recorded };
			if (target.controlPlane === 'single' && (steering === 'dns-failover' || steering === 'webhook')) {
				notes.push(
					`Control plane is running in single mode: ${steering} updates pause while the control host is down. Use external-lb or vip for steering that keeps failing over without the control plane.`,
				);
			}
		}
	}

	// ---- Agent plane ----
	const agentApplied = facts.appliedByPlane?.agent ?? legacyPlaneApplied(facts.applied ?? null, 'agent');
	if (includes('agent')) {
		if (target.agent === 'standard') {
			if (agentApplied) {
				for (const name of agentApplied.flags)
					if (name in FEATURE_FLAGS) flags.push(flagChange(name as FeatureName, false, 'agent'));
			}
			nextAppliedByPlane.agent = null;
		} else {
			for (const name of HA_AGENT_FLAGS) flags.push(flagChange(name, true, 'agent'));
			nextAppliedByPlane.agent = { mode: 'ha', flags: [...HA_AGENT_FLAGS], settings: [] };
		}
	}

	// ---- Control Plane ----
	const controlApplied = facts.appliedByPlane?.controlPlane ?? legacyPlaneApplied(facts.applied ?? null, 'controlPlane');
	if (includes('controlPlane')) {
		if (target.controlPlane === 'single') {
			if (controlApplied) {
				for (const name of controlApplied.flags)
					if (name in FEATURE_FLAGS) flags.push(flagChange(name as FeatureName, false, 'controlPlane'));
			} else if (current.controlPlane === 'ha') {
				for (const name of HA_CONTROL_PLANE_FLAGS) flags.push(flagChange(name, false, 'controlPlane'));
			}
			nextAppliedByPlane.controlPlane = null;
		} else {
			for (const name of HA_CONTROL_PLANE_FLAGS) flags.push(flagChange(name, true, 'controlPlane'));
			nextAppliedByPlane.controlPlane = { mode: 'ha', flags: [...HA_CONTROL_PLANE_FLAGS], settings: [] };
		}
	}

	const profile = profileFromHaPlanes(target);
	const legacyApplied: HaProfileApplied | null =
		profile === 'single'
			? null
			: {
					profile,
					flags: [
						...new Set([
							...(nextAppliedByPlane.workloads?.flags ?? []),
							...(nextAppliedByPlane.agent?.flags ?? []),
							...(nextAppliedByPlane.controlPlane?.flags ?? []),
						]),
					],
					settings: [...(nextAppliedByPlane.workloads?.settings ?? [])],
				};

	cluster.ha = {
		profile,
		planes: target,
		applied: legacyApplied,
		appliedByPlane: nextAppliedByPlane,
	};

	// Required preflight checks scoped to the planes being touched or turned on.
	const preflightSet = new Set<HaCheckId>();
	if (includes('workloads')) {
		for (const id of HA_PLANE_REQUIRED_CHECKS.workloads[target.workloads]) preflightSet.add(id);
	}
	if (includes('agent')) {
		for (const id of HA_PLANE_REQUIRED_CHECKS.agent[target.agent]) preflightSet.add(id);
	}
	if (includes('controlPlane')) {
		for (const id of HA_PLANE_REQUIRED_CHECKS.controlPlane[target.controlPlane]) preflightSet.add(id);
	}
	if (turningOff.length > 0 || (target.workloads === 'single' && target.agent === 'standard' && target.controlPlane === 'single')) {
		preflightSet.add('ha-dependents');
	}
	// If every plane is targeted, align cleanly with `requiredChecksForPlanes`.
	const preflight =
		targeted.length === haPlaneNames.length
			? requiredChecksForPlanes(target, { turningOff })
			: [...preflightSet];

	return finish({
		profile,
		planes: target,
		targetedPlanes: targeted,
		turningOff,
		questions,
		flags,
		cluster: cluster as ClusterConfigUpdate,
		standbyRegion,
		preflight,
		notes,
	});
}

/**
 * Legacy wrapper: plan a `single | ha | ha-dr` profile.
 * `ha` and `ha-dr` enable Workloads HA + Agent HA while keeping Control Plane in its current mode
 * (`single` by default, preserving `ha` if already enabled).
 */
export function haInitPlan(profile: HaProfile, answers: HaInitAnswers = {}, facts: HaInitFacts = {}): HaInitPlan {
	if (!haProfiles.includes(profile)) throw new Error(`Unknown HA profile "${profile}".`);
	const current =
		facts.currentPlanes ??
		(facts.applied
			? {
					workloads: facts.applied.profile,
					agent: 'ha',
					controlPlane: facts.applied.flags.includes('CONTROL_STANDBY') ? 'ha' : 'single',
				}
			: DEFAULT_HA_PLANES);
	const { planes, targetedPlanes } = resolveHaInitTarget({ profile }, current);
	return haInitPlanesPlan(planes, answers, {
		...facts,
		currentPlanes: current,
		targetedPlanes: facts.targetedPlanes ?? targetedPlanes,
	});
}

function legacyPlaneApplied(applied: HaProfileApplied | null, plane: HaPlaneName): HaPlaneApplied | null {
	if (!applied) return null;
	const flags = applied.flags.filter((name) => (FLAG_OWNER[name] ?? 'workloads') === plane);
	const settings = plane === 'workloads' ? applied.settings : [];
	if (flags.length === 0 && settings.length === 0) return null;
	return { mode: plane === 'workloads' ? applied.profile : 'ha', flags, settings };
}

function flagChange(name: FeatureName, value: boolean, plane: HaPlaneName): HaInitFlagChange {
	return { name, value, plane, env: `${featureEnvKey(name)}=${value ? '1' : '0'}` };
}

function finish(input: Omit<HaInitPlan, 'unanswered' | 'settings' | 'envLines'>): HaInitPlan {
	const settings: HaInitSettingChange[] = [];
	for (const [section, values] of Object.entries(input.cluster) as [string, Record<string, unknown>][]) {
		for (const [key, value] of Object.entries(values)) {
			if (section === 'ha' && (key === 'applied' || key === 'appliedByPlane')) continue;
			if (section === 'ha' && key === 'planes' && value && typeof value === 'object') {
				for (const [plane, mode] of Object.entries(value as Record<string, string>))
					settings.push({ path: `ha.planes.${plane}`, value: mode });
				continue;
			}
			settings.push({ path: `${section}.${key}`, value: value as SettingValue });
		}
	}
	return {
		profile: input.profile,
		planes: input.planes,
		targetedPlanes: input.targetedPlanes,
		turningOff: input.turningOff,
		questions: input.questions,
		unanswered: input.questions.filter((question) => question.value === null).map((question) => question.id),
		flags: input.flags,
		cluster: input.cluster,
		settings,
		standbyRegion: input.standbyRegion,
		preflight: input.preflight,
		envLines: [
			...input.flags.map((flag) => flag.env),
			'# on every control-plane host, then restart its control plane: systemctl restart yoal-control-plane',
		],
		notes: input.notes,
	};
}

// ------------------------------------------------------------------ requests and views

/**
 * `POST /api/v1/ha/init` and `yoal ha init`. Accepts either a legacy `profile` or per-plane
 * `planes` (or both; `planes` wins when provided). Without `apply: true` it only plans.
 */
export const haInitRequestSchema = z
	.object({
		profile: z.enum(haProfiles).optional(),
		planes: haPlanesUpdateSchema.optional(),
		answers: haInitAnswersSchema.default({}),
		/** Apply the plan. Refused while flags differ, a question is unanswered or a check fails. */
		apply: z.boolean().default(false),
	})
	.strict()
	.refine((data) => data.profile !== undefined || (data.planes !== undefined && Object.keys(data.planes).length > 0), {
		message: 'Provide a profile or at least one plane mode.',
	});
export type HaInitRequest = z.input<typeof haInitRequestSchema>;

/**
 * `POST /api/v1/ha/apply-flags` (D301): the same plan input as `ha init`, to turn on (or off) the
 * `YOAL_FEATURE_*` lines that plan still needs. The control plane queues the Platform → Environment → Switches
 * `configure` request the dashboard's Turn on step uses; the root helper writes `yoal.env` and
 * restarts the control plane, reverting when it does not come back.
 */
export const haApplyFlagsRequestSchema = z
	.object({
		profile: z.enum(haProfiles).optional(),
		planes: haPlanesUpdateSchema.optional(),
		answers: haInitAnswersSchema.default({}),
	})
	.strict()
	.refine((data) => data.profile !== undefined || (data.planes !== undefined && Object.keys(data.planes).length > 0), {
		message: 'Provide a profile or at least one plane mode.',
	});
export type HaApplyFlagsRequest = z.input<typeof haApplyFlagsRequestSchema>;

/**
 * Why `apply-flags` refused, as the `error` field of its 4xx body. `yoal ha init` prints the
 * `yoal.env` lines by hand on `not-owner`, `helper-unavailable` and `multiple-control-hosts`.
 */
export const haApplyFlagsRefusals = [
	'not-owner',
	'helper-unavailable',
	'multiple-control-hosts',
	'arbiter',
	'nothing-to-change',
	'restart-needed',
	'in-flight',
] as const;
export type HaApplyFlagsRefusal = (typeof haApplyFlagsRefusals)[number];

/** `apply-flags` accepted: the request is queued and the control plane restarts on its own. */
export interface HaApplyFlagsView {
	requestId: string;
	/** The flags the request changes, as `ha init` lists them. */
	flags: HaInitFlagChange[];
	/** `yoal.env` keys set and removed (never values beyond 0/1). */
	set: string[];
	unset: string[];
	message: string;
}

/** `HaInitService.plan`: the plan, what differs from the running install, and the preflight. */
export interface HaInitPlanView {
	plan: HaInitPlan;
	/** Flags whose running value differs from the plan: set these lines and restart first. */
	flagsToChange: HaInitFlagChange[];
	/** Cluster settings whose stored value differs from the plan. */
	settingsToChange: HaInitSettingChange[];
	preflight: z.infer<typeof haPreflightReportSchema>;
	/** True when `apply` would change the install now. */
	ready: boolean;
	/** Why `apply` would refuse now, one sentence each. */
	blockers: string[];
}

/** `HaInitService.apply`: what the one `ClusterConfigService.update` wrote. Flags are never written. */
export interface HaInitApplyView {
	profile: HaProfile;
	planes: HaPlanes;
	applied: HaInitSettingChange[];
	auditId: string | null;
	/** The post-apply smoke test this apply started (D451); poll `GET /api/v1/ha/verify`. */
	verificationId?: string;
}
