import * as z from 'zod';
import {
	haPlaneNames,
	haPlanesSchema,
	type HaPlaneName,
	type HaPlanes,
	type HaProfile,
} from './cluster-config.ts';

/**
 * The preflight and doctor check contract (HA-PLAN H27, W14; Wave 5 foundation). One shape for
 * every surface: `yoal ha preflight`, `yoal doctor`, `yoal ha init`, the REST and MCP read tools and
 * Platform → High availability all show `HaCheck`s, so a check means the same thing everywhere.
 *
 * - `id` is stable and comes from `haCheckIds`; a check that looks at several subjects (one node's
 *   clock, one zone) appears once per subject, with `subject` set.
 * - `status`: `pass`, `warn` (a fact the operator should see; never blocks), `fail` (blocks the
 *   profile) or `skip` (not applicable, or not built yet: `evidence` says which).
 * - `fix` is the exact change that clears it: a command to run, a setting to change, an env line
 *   for `yoal.env`, or a manual step. Null when the check passes or is skipped.
 *
 * The W12 platform-dependency findings (`packages/core/src/ha-preflight.ts`, `HaFinding`) keep their
 * keys as check ids and map onto this shape with `haFindingStatus`; none is dropped. Lane B
 * (`ha/w5-b-ha-commands`) builds the new checks; lane A adds the region checks.
 */

export const haCheckStatuses = ['pass', 'warn', 'fail', 'skip'] as const;
export type HaCheckStatus = (typeof haCheckStatuses)[number];

/** Grouping for display; one area per check id. */
export const haCheckAreas = ['nodes', 'topology', 'time', 'network', 'arbiter', 'certificates', 'steering', 'data', 'capacity', 'platform'] as const;
export type HaCheckArea = (typeof haCheckAreas)[number];

/**
 * Stable check ids, in display order. Never renumber or reuse one: scripts and the dashboard key
 * on them. The last five are the W12 findings (`HaFinding.key`), unchanged.
 */
export const haCheckIds = [
	/** Enough online nodes with the workload roles (ingress, compute, data). */
	'nodes',
	/** Every involved node runs an agent with each capability the enabled planes' flags need (§9, §13.7). */
	'node-capabilities',
	/** Ingress and data nodes span enough zones that losing one zone loses no workload role. */
	'zones',
	/** Every zone is in exactly one region; `ha-dr` has a standby region with a data node (H26). */
	'regions',
	/** Each node's clock is within the lease skew budget of the control plane's. */
	'clocks',
	/** Every overlay link between ingress, data and control nodes is up (WireGuard handshake age). */
	'overlay-links',
	/** The arbiter store answers a conditional write (`If-None-Match`, `If-Match`) correctly (W9). */
	'arbiter-conditional-writes',
	/** Every ingress holds the certificates its routes need, from one issuance (H20). */
	'certificates',
	/** The steering driver is set, its preflight passes, and it sees every ingress (H18). */
	'steering',
	/** Databases have a verified backup or PITR on an off-node store (L1); backups can restore. */
	'backups',
	/** The fleet can lose its largest node (or zone) and still place every copy (N+1). */
	'headroom',
	/** W12: the platform object store is external, not the control host's disk (H28). */
	'platform-store',
	/** W12: registry blobs are not on one node (H28). */
	'registry-storage',
	/** W12: identity has a capable, online node and is movable. */
	'identity',
	/** W12: the mail node is online and movable. */
	'mail',
	/** W12: agents spool telemetry to disk during a control-plane outage. */
	'telemetry-spool',
	/** Agent plane HA (H30): isolated `yoal-dataplane.service` active and synced on every online node. */
	'agent-dataplane',
	/** Agent plane HA (H30): nodes hold fresh cached desired state for cold boot without the control plane. */
	'agent-cache',
	/** Control plane HA (H33): enough online control nodes (2+) when `controlPlane: ha`. */
	'control-nodes',
	/** Control plane HA (H33): control nodes span at least two zones when `controlPlane: ha`. */
	'control-zones',
	/** Control plane `single` inside an HA fleet: Litestream backup health (informational/warn). */
	'control-backup',
	/** Every control-plane host runs the same feature flags (W9 control report, `featureFlagDrift`). */
	'flags-consistent',
	/**
	 * Nothing still depends on an HA feature (`haDependentChecks`): the gate on turning a plane off,
	 * so turning flags off can never strand a resource. One entry per dependent, each with its way back.
	 */
	'ha-dependents',
] as const;
export type HaCheckId = (typeof haCheckIds)[number];

export const HA_CHECK_AREAS: Readonly<Record<HaCheckId, HaCheckArea>> = Object.freeze({
	nodes: 'nodes',
	'node-capabilities': 'nodes',
	zones: 'topology',
	regions: 'topology',
	clocks: 'time',
	'overlay-links': 'network',
	'arbiter-conditional-writes': 'arbiter',
	certificates: 'certificates',
	steering: 'steering',
	backups: 'data',
	headroom: 'capacity',
	'platform-store': 'platform',
	'registry-storage': 'platform',
	identity: 'platform',
	mail: 'platform',
	'telemetry-spool': 'platform',
	'agent-dataplane': 'nodes',
	'agent-cache': 'platform',
	'control-nodes': 'nodes',
	'control-zones': 'topology',
	'control-backup': 'platform',
	'flags-consistent': 'platform',
	'ha-dependents': 'platform',
});

/** Owning HA plane for every check id (HA-PLANES H34). `ha-dependents` entries override per dependent. */
export const HA_CHECK_PLANE: Readonly<Record<HaCheckId, HaPlaneName>> = Object.freeze({
	nodes: 'workloads',
	'node-capabilities': 'agent',
	zones: 'workloads',
	regions: 'workloads',
	clocks: 'agent',
	'overlay-links': 'workloads',
	'arbiter-conditional-writes': 'controlPlane',
	certificates: 'workloads',
	steering: 'workloads',
	backups: 'workloads',
	headroom: 'workloads',
	'platform-store': 'workloads',
	'registry-storage': 'workloads',
	identity: 'workloads',
	mail: 'workloads',
	'telemetry-spool': 'agent',
	'agent-dataplane': 'agent',
	'agent-cache': 'agent',
	'control-nodes': 'controlPlane',
	'control-zones': 'controlPlane',
	'control-backup': 'controlPlane',
	'flags-consistent': 'controlPlane',
	'ha-dependents': 'workloads',
});

/**
 * The checks each plane requires when turned on (HA-PLANES H34).
 *
 * - `workloads` (`ha` / `ha-dr`) checks only workload roles (`ingress`, `compute`, `data`),
 *   off-node storage, steering, certs, backups and headroom—never `control` count or arbiter CAS.
 * - `agent` (`ha`) checks agent capabilities and clock agreement across online nodes.
 * - `controlPlane` (`ha`) checks 2+ control nodes in 2+ zones, conditional-write arbiter and flag
 *   consistency across control hosts. `controlPlane: single` requires none of those.
 */
export const HA_PLANE_REQUIRED_CHECKS = Object.freeze({
	workloads: {
		single: [] as readonly HaCheckId[],
		ha: [
			'nodes',
			'zones',
			'overlay-links',
			'certificates',
			'steering',
			'backups',
			'headroom',
			'platform-store',
			'registry-storage',
		] as readonly HaCheckId[],
		'ha-dr': [
			'nodes',
			'zones',
			'regions',
			'overlay-links',
			'certificates',
			'steering',
			'backups',
			'headroom',
			'platform-store',
			'registry-storage',
		] as readonly HaCheckId[],
	},
	agent: {
		standard: [] as readonly HaCheckId[],
		ha: ['node-capabilities', 'clocks', 'agent-dataplane', 'agent-cache'] as readonly HaCheckId[],
	},
	controlPlane: {
		single: [] as readonly HaCheckId[],
		ha: [
			'control-nodes',
			'control-zones',
			'arbiter-conditional-writes',
			'flags-consistent',
		] as readonly HaCheckId[],
	},
});

/**
 * Required checks for a plane combination (HA-PLANES H34). When `turningOff` names planes moving
 * back to `single`/`standard`, `ha-dependents` is required for those planes.
 */
export function requiredChecksForPlanes(
	planes: HaPlanes,
	options: { turningOff?: readonly HaPlaneName[] } = {},
): HaCheckId[] {
	const ids = new Set<HaCheckId>([
		...HA_PLANE_REQUIRED_CHECKS.workloads[planes.workloads],
		...HA_PLANE_REQUIRED_CHECKS.agent[planes.agent],
		...HA_PLANE_REQUIRED_CHECKS.controlPlane[planes.controlPlane],
	]);
	if ((options.turningOff?.length ?? 0) > 0 || (planes.workloads === 'single' && planes.agent === 'standard' && planes.controlPlane === 'single'))
		ids.add('ha-dependents');
	return [...ids];
}

/**
 * The checks a legacy profile requires before `yoal ha init` applies it. `ha` and `ha-dr` default to
 * `workloads` HA + `agent` HA + `controlPlane: single` (H29, H33), so they no longer block on
 * control-plane standby or conditional-write arbiter checks.
 */
export const HA_PROFILE_REQUIRED_CHECKS: Readonly<Record<HaProfile, readonly HaCheckId[]>> = Object.freeze({
	single: ['ha-dependents'],
	ha: requiredChecksForPlanes({ workloads: 'ha', agent: 'ha', controlPlane: 'single' }),
	'ha-dr': requiredChecksForPlanes({ workloads: 'ha-dr', agent: 'ha', controlPlane: 'single' }),
});

export const haCheckFixKinds = [
	/** A command to run as written, e.g. `yoal nodes update node-b --zone uksouth-2`. */
	'command',
	/** A dashboard or cluster setting, e.g. `Settings → Registry logins → Storage: platform store`. */
	'setting',
	/** An exact line for `yoal.env`, followed by a control-plane restart. */
	'env',
	/** Something outside Yoal: a firewall rule, an NTP server, a balancer probe. */
	'manual',
] as const;
export type HaCheckFixKind = (typeof haCheckFixKinds)[number];

export const haCheckFixSchema = z.object({
	kind: z.enum(haCheckFixKinds),
	/** The exact command, setting, env line or step. */
	value: z.string().min(1).max(1_000),
});
export type HaCheckFix = z.infer<typeof haCheckFixSchema>;

export const haCheckSubjectSchema = z.object({
	kind: z.enum(['platform', 'node', 'zone', 'region', 'database', 'project', 'ingress']),
	id: z.string().min(1).max(100),
	name: z.string().max(120),
});
export type HaCheckSubject = z.infer<typeof haCheckSubjectSchema>;

export const haCheckSchema = z.object({
	id: z.enum(haCheckIds),
	/** Owning HA plane (HA-PLANES H34); defaults from `HA_CHECK_PLANE[id]` when omitted. */
	plane: z.enum(haPlaneNames).optional(),
	title: z.string().min(1).max(200),
	status: z.enum(haCheckStatuses),
	/** What was observed, one fact per entry, with the numbers. Never a secret or a credential. */
	evidence: z.array(z.string().max(1_000)).max(50),
	/** The exact fix; null on `pass` and `skip`. */
	fix: haCheckFixSchema.nullable(),
	/** The node, zone, region, database or project this entry is about; null for the platform. */
	subject: haCheckSubjectSchema.nullable().default(null),
});
export type HaCheck = z.infer<typeof haCheckSchema>;

/** Resolve which plane owns one check entry. */
export function haCheckPlane(check: Pick<HaCheck, 'id' | 'plane'>): HaPlaneName {
	return check.plane ?? HA_CHECK_PLANE[check.id];
}

const haCheckCountsSchema = z.object({
	pass: z.number().int().nonnegative(),
	warn: z.number().int().nonnegative(),
	fail: z.number().int().nonnegative(),
	skip: z.number().int().nonnegative(),
});

export const haPlaneSummarySchema = z.object({
	mode: z.string(),
	ok: z.boolean(),
	counts: haCheckCountsSchema,
});
export type HaPlaneSummary = z.infer<typeof haPlaneSummarySchema>;

/** `yoal ha preflight`, `yoal doctor`, `GET /api/v1/ha/preflight?profile=`. */
export const haPreflightReportSchema = z.object({
	/** The legacy profile derived from `planes.workloads`. */
	profile: z.enum(['single', 'ha', 'ha-dr']),
	/** The three-plane target this report was checked against (HA-PLANES H34). */
	planes: haPlanesSchema.optional(),
	/** Per-plane readiness and counts. */
	planeSummaries: z
		.object({
			workloads: haPlaneSummarySchema,
			agent: haPlaneSummarySchema,
			controlPlane: haPlaneSummarySchema,
		})
		.optional(),
	/** `preflight` checks a target before `init`; `doctor` checks the running install. */
	mode: z.enum(['preflight', 'doctor']),
	/**
	 * True when every required check for the target ran and is `pass` or `warn`. A required check
	 * that is missing or `skip` makes it false (`summarizeHaChecks` / `summarizeHaChecksForPlanes`).
	 */
	ok: z.boolean(),
	counts: haCheckCountsSchema,
	checks: z.array(haCheckSchema).max(1_000),
	generatedAt: z.string(),
});
export type HaPreflightReport = z.infer<typeof haPreflightReportSchema>;

/** A check entry for an id that no lane has built yet: honest `skip`, never a silent pass. */
export function haCheckNotBuilt(id: HaCheckId, title: string, lane: string): HaCheck {
	return { id, plane: HA_CHECK_PLANE[id], title, status: 'skip', evidence: [`Not checked yet: this check is built by ${lane}.`], fix: null, subject: null };
}

/** `HaFinding.severity` (W12) as a check status. */
export function haFindingStatus(severity: 'blocker' | 'warning' | 'info'): HaCheckStatus {
	return severity === 'blocker' ? 'fail' : severity === 'warning' ? 'warn' : 'pass';
}

/** Counts and `ok` for a list of checks against a legacy profile. Pure. */
export function summarizeHaChecks(
	profile: HaProfile,
	checks: readonly HaCheck[],
): { ok: boolean; counts: HaPreflightReport['counts'] } {
	const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
	for (const check of checks) counts[check.status] += 1;
	// A required check must have run and not failed: `skip` (not built, not applicable) is not a pass.
	const ok = HA_PROFILE_REQUIRED_CHECKS[profile].every((id) => {
		const entries = checks.filter((check) => check.id === id);
		return entries.length > 0 && entries.every((check) => check.status === 'pass' || check.status === 'warn');
	});
	return { ok, counts };
}

/** Counts, overall `ok`, and per-plane summaries for a three-plane target (HA-PLANES H34). Pure. */
export function summarizeHaChecksForPlanes(
	planes: HaPlanes,
	checks: readonly HaCheck[],
	options: { turningOff?: readonly HaPlaneName[] } = {},
): {
	ok: boolean;
	counts: HaPreflightReport['counts'];
	planeSummaries: Record<HaPlaneName, HaPlaneSummary>;
} {
	const counts = { pass: 0, warn: 0, fail: 0, skip: 0 };
	for (const check of checks) counts[check.status] += 1;
	const turningOff = new Set<HaPlaneName>(options.turningOff ?? []);
	const allSingle = planes.workloads === 'single' && planes.agent === 'standard' && planes.controlPlane === 'single';
	const summarizePlane = (plane: HaPlaneName, mode: string, required: readonly HaCheckId[]): HaPlaneSummary => {
		const own = checks.filter((check) => haCheckPlane(check) === plane);
		const planeCounts = { pass: 0, warn: 0, fail: 0, skip: 0 };
		for (const check of own) planeCounts[check.status] += 1;
		const reqIds = [...required];
		if (turningOff.has(plane) || (allSingle && plane === 'workloads')) reqIds.push('ha-dependents');
		const ok = reqIds.every((id) => {
			const entries =
				id === 'ha-dependents' && !allSingle
					? own.filter((check) => check.id === 'ha-dependents')
					: checks.filter((check) => check.id === id);
			// Turning a single plane off with zero dependents for that plane has either a passing
			// `ha-dependents` entry or only dependents from other planes.
			if (id === 'ha-dependents' && !allSingle && entries.length === 0) return true;
			return entries.length > 0 && entries.every((check) => check.status === 'pass' || check.status === 'warn');
		});
		return { mode, ok, counts: planeCounts };
	};
	const planeSummaries: Record<HaPlaneName, HaPlaneSummary> = {
		workloads: summarizePlane('workloads', planes.workloads, HA_PLANE_REQUIRED_CHECKS.workloads[planes.workloads]),
		agent: summarizePlane('agent', planes.agent, HA_PLANE_REQUIRED_CHECKS.agent[planes.agent]),
		controlPlane: summarizePlane('controlPlane', planes.controlPlane, HA_PLANE_REQUIRED_CHECKS.controlPlane[planes.controlPlane]),
	};
	const ok = planeSummaries.workloads.ok && planeSummaries.agent.ok && planeSummaries.controlPlane.ok;
	return { ok, counts, planeSummaries };
}

// ------------------------------------------------------------------ flags-consistent

/**
 * Flags that differ between control-plane hosts, and hosts that did not report theirs. A flag a
 * host omits counts as `null` (unknown), which differs from any value. Pure.
 */
export function featureFlagDrift(hosts: ReadonlyArray<{ name: string; flags: Readonly<Record<string, boolean>> | null }>): {
	differences: Array<{ flag: string; values: Record<string, boolean | null> }>;
	unreported: string[];
} {
	const reported = hosts.filter((host) => host.flags !== null) as Array<{ name: string; flags: Readonly<Record<string, boolean>> }>;
	const names = [...new Set(reported.flatMap((host) => Object.keys(host.flags)))].sort();
	const differences: Array<{ flag: string; values: Record<string, boolean | null> }> = [];
	for (const flag of names) {
		const values = Object.fromEntries(reported.map((host) => [host.name, host.flags[flag] ?? null])) as Record<string, boolean | null>;
		if (new Set(Object.values(values)).size > 1) differences.push({ flag, values });
	}
	return { differences, unreported: hosts.filter((host) => host.flags === null).map((host) => host.name) };
}

// ------------------------------------------------------------------ ha-dependents

/** What can still depend on an HA feature, and so blocks `--profile single`. */
export const haDependentKinds = [
	/** A database with `durability: sync` (`SYNC_REPLICA`). */
	'sync-database',
	/** A database with `failover_mode: auto` (`DB_AUTO_PROMOTE`). */
	'armed-database',
	/**
	 * A workload whose attachments go through the endpoints gateway (`ENDPOINTS_GATEWAY`). Read from
	 * `workloads.endpoints_gateway`, which the Wave 5 review-debt lane adds; until that column exists
	 * there is nothing to read and no entry.
	 */
	'gateway-attachment',
	/** An enrolled control-plane standby (`CONTROL_STANDBY`). */
	'control-standby',
	/** A node in a region other than `default` (`REGIONS`). */
	'region',
	/** A steering driver other than `direct` (`STEERING`). */
	'steering',
] as const;
export type HaDependentKind = (typeof haDependentKinds)[number];

export interface HaDependent {
	kind: HaDependentKind;
	id: string;
	name: string;
}

/** The per-resource way back (HA-PLAN §9 "Turning it off"), as the exact fix. */
export function haDependentFix(dependent: HaDependent): HaCheckFix {
	switch (dependent.kind) {
		case 'sync-database':
			return { kind: 'command', value: `yoal db durability ${dependent.name} --async` };
		case 'armed-database':
			return { kind: 'command', value: `yoal db failover ${dependent.name} --disarm` };
		case 'gateway-attachment':
			return {
				kind: 'manual',
				value: `Keep YOAL_FEATURE_ENDPOINTS_GATEWAY=1 until ${dependent.name} no longer reaches its database through the gateway: redeploy it once its database is on its own node.`,
			};
		case 'control-standby':
			return {
				kind: 'manual',
				value: `Demote the control-plane standby on ${dependent.name}: stop its control plane and remove it from the standby set (docs/OPS.md, control-plane standby).`,
			};
		case 'region':
			return { kind: 'setting', value: `PATCH /api/v1/nodes/${dependent.id} {"region": "default"} (node ${dependent.name})` };
		case 'steering':
			return { kind: 'setting', value: 'cluster_config steering.driver = direct (Platform → High availability → Steering)' };
	}
}

const DEPENDENT_TITLES: Readonly<Record<HaDependentKind, string>> = {
	'sync-database': 'A database is synchronous',
	'armed-database': 'A database has automatic failover armed',
	'gateway-attachment': 'An app reaches its database through the endpoints gateway',
	'control-standby': 'A control-plane standby is enrolled',
	region: 'A node is in a named region',
	steering: 'A steering driver is in use',
};

const DEPENDENT_SUBJECTS: Readonly<Record<HaDependentKind, HaCheckSubject['kind']>> = {
	'sync-database': 'database',
	'armed-database': 'database',
	'gateway-attachment': 'project',
	'control-standby': 'node',
	region: 'node',
	steering: 'platform',
};

/** Which HA plane each dependent kind belongs to, so turning one plane off checks only its own dependents. */
export const HA_DEPENDENT_PLANE: Readonly<Record<HaDependentKind, HaPlaneName>> = Object.freeze({
	'sync-database': 'workloads',
	'armed-database': 'agent',
	'gateway-attachment': 'workloads',
	'control-standby': 'controlPlane',
	region: 'workloads',
	steering: 'workloads',
});

/** The `ha-dependents` check: one `fail` per dependent with its way back, or one `pass`. Pure. */
export function haDependentChecks(dependents: readonly HaDependent[]): HaCheck[] {
	if (dependents.length === 0)
		return [
			{
				id: 'ha-dependents',
				plane: 'workloads',
				title: 'Nothing depends on an HA feature',
				status: 'pass',
				evidence: ['No sync or armed database, gateway attachment, control standby, region or steering driver.'],
				fix: null,
				subject: null,
			},
		];
	return dependents.map((dependent) => ({
		id: 'ha-dependents',
		plane: HA_DEPENDENT_PLANE[dependent.kind],
		title: DEPENDENT_TITLES[dependent.kind],
		status: 'fail',
		evidence: [`${dependent.name} still depends on an HA feature; turning the flags off would strand it.`],
		fix: haDependentFix(dependent),
		subject: { kind: DEPENDENT_SUBJECTS[dependent.kind], id: dependent.id, name: dependent.name },
	}));
}
