import {
	HA_CHECK_AREAS,
	HA_PROFILE_REQUIRED_CHECKS,
	featureEnvKey,
	haCheckIds,
	haCheckPlane,
	haDrillConfirmationIssue,
	type AgentHaMode,
	type ControlPlaneHaMode,
	type FeatureName,
	type HaCheck,
	type HaCheckArea,
	type HaCheckFix,
	type HaCheckId,
	type HaCheckStatus,
	type HaDrillScenario,
	type HaInitAnswers,
	type HaInitPlanView,
	type HaPlaneName,
	type HaPlanes,
	type HaProfile,
	type NodeRole,
	type RegionPromotionView,
	type RegionsView,
	type WorkloadsHaMode
} from '@yoal/contracts';
import { nodeRoleCopy } from '../../../_lib/node-roles.js';

/**
 * The guided setup on Platform → High availability, as pure functions: what the machines still
 * lack, which step is current, whether apply may be pressed, how each check and its fix read, the
 * drill gates and the honest database failover state. The Svelte components only render what these
 * return, so the tests here cover the rules the page enforces.
 */

// ------------------------------------------------------------------ profiles

/**
 * The display name of each profile, used for every label on the page. The id (`single`, `ha`,
 * `ha-dr`) is what commands and the API take, and stays in code font where it appears.
 */
export const profileLabel: Readonly<Record<HaProfile, string>> = {
	single: 'Single',
	ha: 'HA',
	'ha-dr': 'HA with disaster recovery'
};

export const planeLabels: Readonly<Record<HaPlaneName, string>> = {
	workloads: 'Workloads',
	agent: 'Agent',
	controlPlane: 'Control Plane'
};

export const planeDescriptions: Readonly<
	Record<HaPlaneName, { priority: string; summary: string; singleNote: string }>
> = {
	workloads: {
		priority: 'Priority 1',
		summary: 'Apps, ingress routing, certificates, steering and databases. Highest priority — must never go down.',
		singleNote: 'One edge and manual recovery.'
	},
	agent: {
		priority: 'Priority 2',
		summary: 'Node agents managing workloads, health checks, clocks, telemetry spooling and autonomous failover.',
		singleNote: 'Standard single-node agent mode.'
	},
	controlPlane: {
		priority: 'Optional HA',
		summary: 'Dashboard, API, deploys and settings. Safe to run in single mode inside an HA fleet.',
		singleNote: 'Single mode (backed up via Litestream). Workloads and agents keep running if this host restarts; dashboard and deploys pause until back.'
	}
};

export function planeModeLabel(plane: HaPlaneName, mode: string): string {
	if (plane === 'workloads') return profileLabel[mode as WorkloadsHaMode] ?? mode;
	if (plane === 'agent') return (mode as AgentHaMode) === 'ha' ? 'HA' : 'Standard';
	return (mode as ControlPlaneHaMode) === 'ha' ? 'Warm Standby' : 'Single';
}

export function isPlaneHa(planes: HaPlanes, plane: HaPlaneName): boolean {
	if (plane === 'workloads') return planes.workloads !== 'single';
	if (plane === 'agent') return planes.agent === 'ha';
	return planes.controlPlane === 'ha';
}

export function anyPlaneHa(planes: HaPlanes): boolean {
	return isPlaneHa(planes, 'workloads') || isPlaneHa(planes, 'agent') || isPlaneHa(planes, 'controlPlane');
}

export const profileChoices: ReadonlyArray<{ id: HaProfile; label: string; summary: string }> = [
	{
		id: 'single',
		label: profileLabel.single,
		summary:
			'One edge and manual recovery. After HA, it puts back the cluster settings HA changed and turns its features off.'
	},
	{
		id: 'ha',
		label: profileLabel.ha,
		summary:
			'Several ingress nodes, steering, a control-plane standby and database replicas across zones, in one region.'
	},
	{
		id: 'ha-dr',
		label: profileLabel['ha-dr'],
		summary:
			'HA, plus a standby region with async replicas that a person promotes when the primary region is lost.'
	}
];

/**
 * What returning to `single` does and does not undo, as `ha init --profile single` behaves
 * (`haInitPlan`'s single plan and `HaInitService`), in the order the setup walks it: dependents
 * first, then the features, then the one settings change. For the page to list.
 */
export const undoFacts: readonly string[] = [
	'It sets the profile to single and puts back each cluster setting an earlier HA apply recorded changing, at its earlier value. A setting nothing recorded is left as it is.',
	'It is refused while anything still depends on an HA feature, such as a synchronous or armed database, an enrolled standby or a node in a named region. Each refusal names its own way back.',
	'Once nothing depends on them, the Turn off step turns off each feature the earlier apply recorded and restarts the control plane. A feature you had on before HA goes off with the rest: turn it back on in Platform → Environment → Switches. With more than one control-plane host, set the same YOAL_FEATURE_…=0 lines in yoal.env on each.',
	'Steering goes back to the driver it had before, usually direct, in the same change. After a driver that writes at a provider (a floating IP, DNS records, a webhook target), set steering to direct and withdraw what it wrote by hand first: the way back is refused until then.'
];

// ------------------------------------------------------------------ questions

const OPTION_LABELS: Readonly<Record<string, string>> = {
	'external-lb': 'A load balancer you run (external-lb)',
	'dns-failover': 'DNS failover records (dns-failover)',
	vip: 'A floating IP between nodes (vip)',
	webhook: 'A webhook that updates your balancer (webhook)',
	'cloud-lb': 'A cloud load balancer Yoal manages (cloud-lb)',
	'cloudflare-tunnel': 'A Cloudflare Tunnel (cloudflare-tunnel)',
	shared: 'One certificate on every ingress (shared)',
	'per-node': 'Each node issues its own (per-node)'
};

/** A readable label for a question option; unknown values (a region name) read as themselves. */
export function optionLabel(value: string): string {
	return OPTION_LABELS[value] ?? value;
}

/** The answers to send: only values the operator changed from the question's default. */
export function changedAnswers(
	view: HaInitPlanView | undefined,
	answers: HaInitAnswers
): HaInitAnswers {
	if (!view) return answers;
	const out: Record<string, string> = {};
	for (const question of view.plan.questions) {
		const answer = (answers as Record<string, string | undefined>)[question.id];
		if (answer !== undefined && answer !== question.default) out[question.id] = answer;
	}
	return out as HaInitAnswers;
}

// ------------------------------------------------------------------ checks

export const checkStatusLabel: Readonly<Record<HaCheckStatus, string>> = {
	pass: 'Passes',
	warn: 'Warning',
	fail: 'Fails',
	skip: 'Not checked'
};

export const checkStatusTone: Readonly<
	Record<HaCheckStatus, 'success' | 'warning' | 'danger' | 'neutral'>
> = {
	pass: 'success',
	warn: 'warning',
	fail: 'danger',
	skip: 'neutral'
};

export const areaLabel: Readonly<Record<HaCheckArea, string>> = {
	nodes: 'Nodes',
	topology: 'Zones and regions',
	time: 'Clocks',
	network: 'Network',
	arbiter: 'Arbiter',
	certificates: 'Certificates',
	steering: 'Steering',
	data: 'Data',
	capacity: 'Capacity',
	platform: 'Platform'
};

export const fixKindLabel: Readonly<Record<HaCheckFix['kind'], string>> = {
	command: 'Run',
	setting: 'Change the setting',
	env: 'Set in Platform → Environment (the control plane restarts)',
	manual: 'Do by hand'
};

export interface CheckRow {
	check: HaCheck;
	/** The profile needs this check to pass (or warn) before apply. */
	required: boolean;
	/** This entry stops apply: a required check that fails or did not run. */
	blocks: boolean;
	/**
	 * A required entry that fails but does not stop apply, because applying clears it: on the way
	 * back to `single`, a steering driver that wrote nothing at a provider goes back to `direct` in
	 * the same change (`HaInitService.plan` excuses it, and does not list it among its blockers).
	 */
	clearedByApply: boolean;
}

export interface CheckGroup {
	area: HaCheckArea;
	label: string;
	rows: CheckRow[];
}

const statusOrder: Readonly<Record<HaCheckStatus, number>> = { fail: 0, skip: 1, warn: 2, pass: 3 };

/** One entry fails the target when the plan requires its check and it is neither `pass` nor `warn`. */
function failsRequired(
	requiredIds: readonly HaCheckId[],
	check: HaCheck,
	turningOff?: readonly HaPlaneName[]
): boolean {
	if (!requiredIds.includes(check.id)) return false;
	if (check.id === 'ha-dependents' && turningOff && turningOff.length > 0 && turningOff.length < 3) {
		if (!turningOff.includes(haCheckPlane(check))) return false;
	}
	return check.status !== 'pass' && check.status !== 'warn';
}

/**
 * The one entry the server excuses: on turning Workloads off, the platform-level `ha-dependents`
 * entry for a steering driver, when the server's blockers do not name it.
 */
function excused(profile: HaProfile, check: HaCheck, blockers: readonly string[] | undefined): boolean {
	return (
		blockers !== undefined &&
		profile === 'single' &&
		check.id === 'ha-dependents' &&
		check.subject?.kind === 'platform' &&
		!blockers.some((blocker) => blocker.startsWith(`${check.title}:`))
	);
}

/**
 * Every check, grouped by area in contract order; inside an area the worst first. Pass
 * `requiredIds` from `view.plan.preflight` so checks are evaluated against the exact planes being
 * configured (never blocking Workloads HA on Control Plane checks).
 */
export function groupChecks(
	profile: HaProfile,
	checks: readonly HaCheck[],
	blockers?: readonly string[],
	options: { requiredIds?: readonly HaCheckId[]; turningOff?: readonly HaPlaneName[] } = {}
): CheckGroup[] {
	const requiredIds = options.requiredIds ?? HA_PROFILE_REQUIRED_CHECKS[profile];
	const all = [...checks];
	for (const id of requiredIds)
		if (!all.some((check) => check.id === id))
			all.push({
				id,
				title: `${id}: not reported`,
				status: 'skip',
				evidence: ['The control plane did not report this check.'],
				fix: null,
				subject: null
			});
	const rank = (check: HaCheck) => haCheckIds.indexOf(check.id);
	const groups = new Map<HaCheckArea, CheckRow[]>();
	for (const check of all.sort(
		(a, b) => rank(a) - rank(b) || statusOrder[a.status] - statusOrder[b.status]
	)) {
		const area = HA_CHECK_AREAS[check.id];
		const rows = groups.get(area) ?? [];
		const fails = failsRequired(requiredIds, check, options.turningOff);
		const cleared = fails && excused(profile, check, blockers);
		rows.push({
			check,
			required: requiredIds.includes(check.id),
			blocks: fails && !cleared,
			clearedByApply: cleared
		});
		groups.set(area, rows);
	}
	return [...groups.entries()].map(([area, rows]) => ({ area, label: areaLabel[area], rows }));
}

/** A key unique within a check list: one id can repeat for several subjects, or with none. */
export function checkRowKey(row: CheckRow, index: number): string {
	const subject = row.check.subject;
	return `${row.check.id}:${subject ? `${subject.kind}:${subject.id}` : 'platform'}:${index}`;
}

// ------------------------------------------------------------------ apply

export interface ApplyGate {
	enabled: boolean;
	/** Why apply is refused, one sentence each; empty when enabled. */
	reasons: string[];
}

/**
 * Whether **Apply** may be pressed. Refused while there is no plan, the plan is out of date (the
 * answers changed since it loaded), a question has no answer, a flag still differs from the plan,
 * or any check the profile requires fails or did not run. The server refuses the same cases; the
 * page never offers a button the server would refuse.
 */
export function applyGate(
	view: HaInitPlanView | undefined,
	options: { canApply: boolean; stale?: boolean; applying?: boolean }
): ApplyGate {
	const reasons: string[] = [];
	if (!options.canApply) reasons.push('Only a platform admin can apply a profile.');
	if (!view) {
		reasons.push('The plan has not loaded yet.');
		return { enabled: false, reasons };
	}
	if (options.stale) reasons.push('The plan is being checked again for your answers.');
	if (options.applying) reasons.push('Applying.');
	for (const id of view.plan.unanswered) reasons.push(`Answer the ${id} question.`);
	if (view.flagsToChange.length > 0)
		reasons.push(
			`${view.flagsToChange.length} feature flag${view.flagsToChange.length === 1 ? '' : 's'} must be turned on first (the Turn on step); standby control planes take them from the primary.`
		);
	const failing = groupChecks(view.plan.profile, view.preflight.checks, view.blockers, {
		requiredIds: view.plan.preflight,
		turningOff: view.plan.turningOff
	})
		.flatMap((group) => group.rows)
		.filter((row) => row.blocks);
	if (failing.length > 0)
		reasons.push(
			`${failing.length} required check${failing.length === 1 ? '' : 's'} must pass first: ${[...new Set(failing.map((row) => row.check.id))].join(', ')}.`
		);
	for (const blocker of view.blockers) if (!reasons.includes(blocker)) reasons.push(blocker);
	if (!view.ready && reasons.length === 0)
		reasons.push(
			view.settingsToChange.length === 0
				? 'Nothing to change: this install already has these settings.'
				: 'The control plane says the plan is not ready to apply.'
		);
	return { enabled: reasons.length === 0, reasons };
}

/** True when applying the plan changes nothing: same plane modes and no setting/flag differs. */
export function planIsNoop(
	view: HaInitPlanView,
	currentProfile: HaProfile,
	currentPlanes?: HaPlanes
): boolean {
	const samePlanes = currentPlanes
		? view.plan.planes.workloads === currentPlanes.workloads &&
			view.plan.planes.agent === currentPlanes.agent &&
			view.plan.planes.controlPlane === currentPlanes.controlPlane
		: view.plan.profile === currentProfile;
	return samePlanes && view.settingsToChange.length === 0 && view.flagsToChange.length === 0;
}

// ------------------------------------------------------------------ machines

/** Workload HA roles: what Workloads HA needs without forcing a standby control plane. */
export const HA_WORKLOAD_ROLES = ['ingress', 'compute', 'data'] as const satisfies readonly NodeRole[];
export type HaWorkloadRole = (typeof HA_WORKLOAD_ROLES)[number];

/** All member roles when Control Plane HA is also enabled. */
export const HA_MEMBER_ROLES = ['ingress', 'compute', 'data', 'control'] as const satisfies readonly NodeRole[];
export type HaMemberRole = (typeof HA_MEMBER_ROLES)[number];

/** What having a second machine with the role buys, to finish "… more machines, so …". */
const MEMBER_ROLE_GAIN: Readonly<Record<HaMemberRole, string>> = {
	ingress: 'visitors have a second machine to reach',
	compute: 'app copies have a second machine to run on',
	data: 'a database has a replica on another machine',
	control: 'the control plane has a standby'
};

/** Each member role in plain words (the names every infrastructure page uses), and what a second one buys. */
export const memberRoleInfo: Readonly<Record<HaMemberRole, { label: string; does: string; lost: string }>> =
	Object.fromEntries(
		HA_MEMBER_ROLES.map((role) => [role, { ...nodeRoleCopy[role], lost: MEMBER_ROLE_GAIN[role] }])
	) as Record<HaMemberRole, { label: string; does: string; lost: string }>;

/** A node as the setup needs it: where it is, whether it answers, and what it may run. */
export interface SetupMachine {
	id: string;
	name: string;
	status: string;
	online: boolean;
	zone: string;
	roles: readonly NodeRole[];
	/** The node that holds the control plane today. */
	edge: boolean;
}

/** How many machines each member role needs (`HaDoctorService`'s `nodes` and `zones` checks). */
export const HA_MACHINES_PER_ROLE = 2;
export const HA_MIN_ZONES = 2;

export interface MachineNeed {
	id: HaMemberRole | 'zones';
	label: string;
	have: number;
	need: number;
	met: boolean;
	/** What is still missing, one sentence; empty when met. */
	missing: string;
}

/** The roles `machine` does not hold yet for the active scope (workloads-only or control-plane). */
export function missingMemberRoles(
	machine: Pick<SetupMachine, 'roles'>,
	roles: readonly HaMemberRole[] = HA_WORKLOAD_ROLES
): HaMemberRole[] {
	return roles.filter((role) => !machine.roles.includes(role));
}

/**
 * What the machines still lack for the targeted plane:
 * - Workloads HA checks `ingress`, `compute`, `data` across 2+ zones (never `control`).
 * - Control Plane HA checks `control` across 2+ zones.
 */
export function machineNeeds(
	machines: readonly SetupMachine[],
	options: { roles?: readonly HaMemberRole[] } = {}
): MachineNeed[] {
	const roles = options.roles ?? HA_WORKLOAD_ROLES;
	const online = machines.filter((machine) => machine.online);
	const holders = (role: NodeRole) => online.filter((machine) => machine.roles.includes(role));
	const needs: MachineNeed[] = roles.map((role) => {
		const have = holders(role).length;
		const short = HA_MACHINES_PER_ROLE - have;
		return {
			id: role,
			label: memberRoleInfo[role].label,
			have,
			need: HA_MACHINES_PER_ROLE,
			met: short <= 0,
			missing:
				short <= 0
					? ''
					: `${short} more online machine${short === 1 ? '' : 's'}, so ${memberRoleInfo[role].lost}.`
		};
	});
	const zoneRoles = roles.filter((role) => role === 'ingress' || role === 'data' || role === 'control');
	const spans = (zoneRoles.length > 0 ? zoneRoles : roles).map(
		(role) => new Set(holders(role).map((machine) => machine.zone)).size
	);
	const zones = Math.min(...spans);
	needs.push({
		id: 'zones',
		label: 'Zones',
		have: zones,
		need: HA_MIN_ZONES,
		met: zones >= HA_MIN_ZONES,
		missing:
			zones >= HA_MIN_ZONES
				? ''
				: 'Machines that share power, network and provider belong in one zone. Put the members in at least two, so losing one zone leaves the other serving.'
	});
	return needs;
}

/** A zone name no machine uses yet, for the next machine: `zone-a`, `zone-b`, … */
export function suggestZone(machines: readonly Pick<SetupMachine, 'zone'>[]): string {
	const used = new Set(machines.map((machine) => machine.zone));
	for (const letter of 'abcdefghijklmnopqrstuvwxyz') if (!used.has(`zone-${letter}`)) return `zone-${letter}`;
	return `zone-${used.size + 1}`;
}

/** A zone name as `node.sh --zone` and the node editor accept it. */
export function zoneIssue(zone: string): string | null {
	const value = zone.trim();
	if (!value) return 'Give the zone a name.';
	if (value.length > 32) return 'A zone name has at most 32 characters.';
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(value))
		return 'Use lowercase letters, digits and single hyphens.';
	return null;
}

// ------------------------------------------------------------------ traffic

export interface SteeringChoice {
	id: string;
	title: string;
	summary: string;
	/** What the operator sets up outside Yoal. */
	youDo: string;
	/** Shown first; the rest sit under "More options". */
	common: boolean;
}

/** The steering drivers in plain words, in the order the setup offers them. */
export const steeringChoices: readonly SteeringChoice[] = [
	{
		id: 'external-lb',
		title: 'A load balancer in front',
		summary:
			'A cloud load balancer or your own HAProxy sends visitors to whichever machines are healthy. Yoal changes nothing at the provider.',
		youDo: 'Point the balancer at every ingress machine and probe /.well-known/yoal/health.',
		common: true
	},
	{
		id: 'dns-failover',
		title: 'DNS failover',
		summary:
			'Yoal keeps one DNS record per healthy machine and removes a machine’s record when it stops answering. Nothing extra to run; slower than a balancer.',
		youDo: 'Yoal needs a Cloudflare API token for your DNS zone (Platform → Domains & HTTPS).',
		common: true
	},
	{
		id: 'vip',
		title: 'A floating IP',
		summary:
			'One address moves between machines on the same network (keepalived). For bare metal and home labs where every machine shares a LAN.',
		youDo: 'Reserve one free address on that network for Yoal to move between machines.',
		common: true
	},
	{
		id: 'webhook',
		title: 'A webhook',
		summary: 'Yoal calls a URL you own whenever the set of healthy machines changes.',
		youDo: 'Run an endpoint that updates your balancer.',
		common: false
	},
	{
		id: 'cloud-lb',
		title: 'A cloud balancer Yoal manages',
		summary: 'Yoal creates and updates the provider’s balancer for you.',
		youDo: 'Give Yoal credentials for the provider.',
		common: false
	},
	{
		id: 'cloudflare-tunnel',
		title: 'A Cloudflare Tunnel',
		summary: 'Every machine dials out to Cloudflare; no inbound ports.',
		youDo: 'Create the tunnel in Cloudflare.',
		common: false
	}
];

/** The choice for a driver id; an id this page does not know reads as itself. */
export function steeringChoice(id: string): SteeringChoice {
	return (
		steeringChoices.find((choice) => choice.id === id) ?? {
			id,
			title: id,
			summary: '',
			youDo: '',
			common: false
		}
	);
}

/** An ingress machine as an `external-lb` balancer needs it. */
export interface BalancerTarget {
	id: string;
	name: string;
	zone: string;
	status: string;
	/**
	 * The address the other machines reach it on (its overlay endpoint, else its public address):
	 * the same one `dns-failover` publishes. Null when Yoal knows no IP for it.
	 */
	address: string | null;
	/** Its agent serves the health endpoint (the `ingress-set` capability). */
	capable: boolean;
}

/** What to type into the balancer for `external-lb`: the origins and the probe. */
export interface BalancerTargets {
	nodes: BalancerTarget[];
	healthPath: string;
	healthPort: number;
	proxyProtocol: 'off' | 'v1' | 'v2';
}

/**
 * Whether a balancer on the internet can reach `address`. Private, shared (CGNAT), loopback and
 * link-local ranges only work for a balancer on the same network, such as HAProxy on the host.
 */
export function addressScope(address: string | null): 'public' | 'private' | 'none' {
	if (!address) return 'none';
	const value = address.trim().toLowerCase();
	const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(value);
	if (v4) {
		const [a, b] = [Number(v4[1]), Number(v4[2])];
		const isPrivate =
			a === 10 ||
			a === 127 ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168) ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254);
		return isPrivate ? 'private' : 'public';
	}
	if (value.includes(':')) {
		const isPrivate =
			value === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(value) || /^fe[89ab][0-9a-f]?:/.test(value);
		return isPrivate ? 'private' : 'public';
	}
	return 'none';
}

// ------------------------------------------------------------------ steps

export const setupStepIds = ['machines', 'storage', 'traffic', 'features', 'checks', 'apply'] as const;
export type SetupStepId = (typeof setupStepIds)[number];
export type SetupStepState = 'done' | 'current' | 'blocked' | 'todo';

const STEP_LABELS: Readonly<Record<SetupStepId, string>> = {
	machines: 'Machines',
	storage: 'Shared storage',
	traffic: 'Traffic',
	features: 'Turn on',
	checks: 'Checks',
	apply: 'Finish'
};

/** A step's name. Turning a plane off turns features off instead of on. */
export function stepLabel(id: SetupStepId, turningOff = false): string {
	if (!turningOff) return STEP_LABELS[id];
	return id === 'features' ? 'Turn off' : id === 'checks' ? 'What still depends on it' : STEP_LABELS[id];
}

/**
 * The steps a plan walks through, in order, adapted to the targeted planes:
 * - Turning any plane off: checks (dependents) → features (=0) → apply.
 * - Control Plane HA only: machines (2 control nodes) → storage (arbiter) → features → checks → apply.
 * - Agent HA only: checks (capabilities & clocks) → apply (plus features if flags change).
 * - Workloads HA: machines → storage → traffic → features → checks → apply.
 */
export function stepOrder(
	profile: HaProfile,
	options: { targetedPlanes?: readonly HaPlaneName[]; turningOff?: readonly HaPlaneName[]; hasFlags?: boolean } = {}
): SetupStepId[] {
	const turningOff = options.turningOff ?? [];
	const targeted = options.targetedPlanes ?? [];
	if (turningOff.length > 0 && turningOff.length === targeted.length)
		return ['checks', 'features', 'apply'];
	if (targeted.length === 1 && targeted[0] === 'controlPlane')
		return ['machines', 'storage', 'features', 'checks', 'apply'];
	if (targeted.length === 1 && targeted[0] === 'agent')
		return options.hasFlags ? ['features', 'checks', 'apply'] : ['checks', 'apply'];
	return profile === 'single'
		? ['checks', 'features', 'apply']
		: ['machines', 'storage', 'traffic', 'features', 'checks', 'apply'];
}

/** Checks the Machines step owns: enough machines per role, in enough zones. */
const MACHINE_CHECKS: readonly string[] = ['nodes', 'zones', 'control-nodes', 'control-zones'];

/**
 * Checks the Shared storage step owns: the platform object store is off the machines, it can
 * break ties (the arbiter), and registry images are on it rather than on one machine's disk.
 */
const STORAGE_CHECKS: readonly string[] = ['platform-store', 'arbiter-conditional-writes', 'registry-storage'];

export interface TurnOnGate {
	enabled: boolean;
	/** Why the features must not be turned on yet; null when they may be. */
	reason: string | null;
}

/**
 * Whether the plan's features may be turned on now. `CONTROL_STANDBY` makes the control plane
 * serve changes only while it holds a lease in the arbiter (W9: it fails closed). Turned on before
 * the object store can do conditional writes, every write is refused with 503, sign-in and agent
 * requests included, and the only way back is to remove the line from `yoal.env` by hand. So the
 * features wait for the arbiter check to pass; a check that did not run is not a pass. The server
 * action applies the same rule.
 */
export function turnOnGate(view: Pick<HaInitPlanView, 'flagsToChange' | 'preflight'>): TurnOnGate {
	const needsArbiter = view.flagsToChange.some((flag) => flag.value && flag.name === 'CONTROL_STANDBY');
	if (!needsArbiter) return { enabled: true, reason: null };
	const arbiter = view.preflight.checks.filter((check) => check.id === 'arbiter-conditional-writes');
	if (arbiter.length > 0 && arbiter.every((check) => check.status === 'pass'))
		return { enabled: true, reason: null };
	return {
		enabled: false,
		reason:
			'Finish Shared storage first. One of these features (the control-plane standby) makes this control plane accept changes only while it holds a lease in that store. Turned on without it, the dashboard would refuse every change, signing in included, until the line is removed from yoal.env by hand.'
	};
}

/**
 * True for a failing entry that turning the plan's flags on clears: its fix is the `yoal.env` line
 * of a flag the plan still has to change. The Turn on step owns these, so the Checks step does not
 * list the same thing twice.
 */
export function clearedByFlags(check: HaCheck, view: Pick<HaInitPlanView, 'flagsToChange'>): boolean {
	const fix = check.fix;
	if (!fix || fix.kind !== 'env') return false;
	return view.flagsToChange.some((flag) => fix.value.includes(flag.env));
}

export interface SetupStepRows {
	machines: CheckRow[];
	storage: CheckRow[];
	traffic: CheckRow[];
	/** Entries that pass once the features are on. */
	features: CheckRow[];
	/** Everything else, worst first. */
	checks: CheckRow[];
}

/**
 * Every check row of the plan, given to the step that fixes it: `nodes` and `zones` to Machines,
 * the object store, arbiter and registry entries to Shared storage, `steering` to Traffic (unless
 * the flag is what it waits for), flag-dependent entries to Turn on, the rest to Checks.
 */
export function stepRows(view: HaInitPlanView): SetupStepRows {
	const targeted = new Set<HaPlaneName>(view.plan.targetedPlanes);
	const rows = groupChecks(view.plan.profile, view.preflight.checks, view.blockers, {
		requiredIds: view.plan.preflight,
		turningOff: view.plan.turningOff
	})
		.flatMap((group) => group.rows)
		.filter((row) => targeted.size === 0 || targeted.has(haCheckPlane(row.check)) || row.required);
	const out: SetupStepRows = { machines: [], storage: [], traffic: [], features: [], checks: [] };
	for (const row of rows) {
		if (row.check.status !== 'pass' && clearedByFlags(row.check, view)) out.features.push(row);
		else if (MACHINE_CHECKS.includes(row.check.id)) out.machines.push(row);
		else if (STORAGE_CHECKS.includes(row.check.id)) out.storage.push(row);
		else if (row.check.id === 'steering') out.traffic.push(row);
		else out.checks.push(row);
	}
	out.checks.sort((a, b) => statusOrder[a.check.status] - statusOrder[b.check.status]);
	return out;
}

export interface SetupStep {
	id: SetupStepId;
	state: SetupStepState;
	/** One line beside the step's name: what is done or what is left. */
	summary: string;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * The state of each step. A step is `done` when nothing it owns stops apply; the first step that
 * is not done is `current`; a later one with a known failure is `blocked`, so the operator sees it
 * coming; the rest are `todo`. Finish is current only when apply may be pressed, and done when
 * the plan changes nothing from the profile the install already runs.
 */
export function setupSteps(input: {
	view: HaInitPlanView | undefined;
	gate: ApplyGate;
	/** The profile the install runs now: a plan that changes nothing from it is already applied. */
	currentProfile?: HaProfile;
	currentPlanes?: HaPlanes;
}): SetupStep[] {
	const { view, gate } = input;
	if (!view)
		return stepOrder('ha').map((id, index) => ({
			id,
			state: index === 0 ? 'current' : 'todo',
			summary: index === 0 ? 'Checking…' : ''
		}));
	const profile = view.plan.profile;
	const turningOff = view.plan.turningOff.length > 0 && view.plan.turningOff.length === view.plan.targetedPlanes.length;
	const rows = stepRows(view);
	const blocking = (list: CheckRow[]) => list.filter((row) => row.blocks).length;
	const flags = view.flagsToChange.length;
	const steering = view.plan.questions.find((question) => question.id === 'steering');
	const needsArbiter = view.plan.preflight.includes('arbiter-conditional-writes');
	const facts: Record<Exclude<SetupStepId, 'apply'>, { ok: boolean; known: boolean; summary: string }> = {
		machines: {
			ok: blocking(rows.machines) === 0,
			known: true,
			summary:
				blocking(rows.machines) === 0
					? 'Enough machines, in enough zones'
					: 'More machines or zones needed'
		},
		storage: {
			ok: blocking(rows.storage) === 0,
			known: true,
			summary:
				blocking(rows.storage) === 0
					? needsArbiter
						? 'Off-node store verified as arbiter'
						: 'Off-node store ready for artifacts and registry'
					: needsArbiter
						? 'An arbiter-capable object store is needed'
						: 'An external object store is needed'
		},
		traffic: {
			ok: blocking(rows.traffic) === 0 && !view.plan.unanswered.includes('steering'),
			known: true,
			summary: steering?.value ? steeringChoice(steering.value).title : 'Choose how visitors arrive'
		},
		features: {
			ok: flags === 0,
			known: true,
			summary:
				flags === 0
					? 'Features match'
					: `${count(flags, 'feature')} to turn ${turningOff ? 'off' : 'on'}`
		},
		checks: {
			ok: blocking(rows.checks) === 0,
			// Turning HA on, a check can fail only because its feature is still off.
			known: turningOff || flags === 0,
			summary:
				blocking(rows.checks) === 0
					? 'Nothing is blocking'
					: `${count(blocking(rows.checks), 'thing')} to fix`
		}
	};
	const order = stepOrder(profile, {
		targetedPlanes: view.plan.targetedPlanes,
		turningOff: view.plan.turningOff,
		hasFlags: view.plan.flags.length > 0
	}).filter((id): id is Exclude<SetupStepId, 'apply'> => id !== 'apply');
	const firstOpen = order.findIndex((id) => !facts[id].ok);
	const steps: SetupStep[] = order.map((id, index) => ({
		id,
		state: facts[id].ok
			? 'done'
			: index === firstOpen
				? 'current'
				: facts[id].known
					? 'blocked'
					: 'todo',
		summary: facts[id].summary
	}));
	const applied =
		input.currentProfile !== undefined && planIsNoop(view, input.currentProfile, input.currentPlanes);
	steps.push({
		id: 'apply',
		state: applied ? 'done' : gate.enabled ? 'current' : 'todo',
		summary: applied ? 'Applied' : gate.enabled ? 'Ready to apply' : 'After the steps above'
	});
	return steps;
}

/**
 * One cluster setting the plan writes, in plain words, for the Finish step. A setting this page
 * does not know reads as `path → value`, so nothing a plan changes is ever left out.
 */
export function settingInWords(setting: { path: string; value: unknown }): string {
	const value = Array.isArray(setting.value) ? setting.value.join(', ') : String(setting.value);
	switch (setting.path) {
		case 'ha.profile':
			return setting.value === 'single'
				? 'The overall profile goes back to single: one edge, recovery by hand.'
				: `The overall profile is ${profileLabel[setting.value as HaProfile] ?? value}.`;
		case 'ha.planes.workloads':
			return `Workloads plane: ${planeModeLabel('workloads', value)}.`;
		case 'ha.planes.agent':
			return `Agent plane: ${planeModeLabel('agent', value)}.`;
		case 'ha.planes.controlPlane':
			return setting.value === 'ha'
				? 'Control Plane: Warm Standby (HA).'
				: 'Control Plane: Single mode (workloads and agents remain HA if the control host restarts).';
		case 'steering.driver':
			return setting.value === 'direct'
				? 'Traffic goes straight to one machine again; nothing steers it.'
				: `Traffic is steered by: ${steeringChoice(value).title.toLowerCase()}.`;
		case 'steering.stacked':
			return value
				? `Between regions, traffic is also steered by: ${value}.`
				: 'No second steering layer between regions.';
		case 'failover.enabled':
			return setting.value
				? 'The failover controller is on: copies on a lost machine move to a healthy one.'
				: 'The failover controller is off: a lost machine is reported, not acted on.';
		case 'replicas.spread':
			return setting.value === 'zone'
				? 'Copies of an app or database are spread across zones.'
				: `Copies are spread by ${value}.`;
		default:
			return `${setting.path} → ${value || '(empty)'}`;
	}
}

/** The step the setup opens on: the first that is not done, else the last. */
export function currentStep(steps: readonly SetupStep[]): SetupStepId {
	return (steps.find((step) => step.state !== 'done') ?? steps[steps.length - 1]!).id;
}

// ------------------------------------------------------------------ drills

/** Contract text without its design-plan references ("(HA-PLAN §10)"), which UI text never cites. */
export function withoutPlanRefs(text: string): string {
	return text.replace(/\s*\((?:HA-PLAN|W\d+|H\d+|D\d+)[^)]*\)/g, '').trim();
}

export interface DrillGate {
	enabled: boolean;
	/** Why the run button is off; null when it may run. */
	reason: string | null;
}

/**
 * Whether a drill may run from the dashboard. A lab-only scenario never runs here; a scenario whose
 * flags are off is refused with the env line; the resource must be named; a `typed` scenario needs
 * the resource name typed back exactly; a `confirm` scenario needs the box ticked. The confirmation
 * rule is the contract's own (`haDrillConfirmationIssue`), so the page and the runner agree.
 */
export function drillGate(
	scenario: HaDrillScenario,
	input: {
		resource: string;
		typed: string;
		confirmed: boolean;
		flags: Partial<Record<FeatureName, boolean>>;
		canRun: boolean;
		drillDatabase?: string;
	}
): DrillGate {
	if (!input.canRun) return { enabled: false, reason: 'Only a platform admin can run a drill.' };
	if (scenario.availability !== 'fleet')
		return {
			enabled: false,
			reason:
				`Runs in the lab only. ${withoutPlanRefs(scenario.fleetUnavailableReason ?? '')}`.trim()
		};
	const missing = scenario.flags.filter((name) => !input.flags[name]);
	if (missing.length > 0)
		return {
			enabled: false,
			reason: `Needs ${missing.map((name) => `${featureEnvKey(name)}=1`).join(', ')}.`
		};
	if (scenario.id === 'database-failover' && !input.drillDatabase?.trim())
		return {
			enabled: false,
			reason: 'Name a disposable copy of the database: a drill never promotes the database itself.'
		};
	const confirm =
		scenario.confirmation === 'typed'
			? input.typed
			: scenario.confirmation === 'confirm'
				? input.confirmed || undefined
				: undefined;
	const issue = haDrillConfirmationIssue(
		scenario,
		input.resource,
		confirm === true ? true : typeof confirm === 'string' ? confirm : undefined
	);
	return issue ? { enabled: false, reason: issue } : { enabled: true, reason: null };
}

/** What the run request carries as `confirm` for a scenario, given what the operator entered. */
export function drillConfirmValue(
	scenario: Pick<HaDrillScenario, 'confirmation'>,
	typed: string,
	confirmed: boolean
): true | string | undefined {
	if (scenario.confirmation === 'typed') return typed.trim() || undefined;
	if (scenario.confirmation === 'confirm') return confirmed ? true : undefined;
	return undefined;
}

/** A measured duration for the results table. */
export function formatMs(value: number | null | undefined): string {
	if (value === null || value === undefined) return '—';
	if (value < 1_000) return `${value} ms`;
	if (value < 120_000) return `${(value / 1_000).toFixed(1)} s`;
	return `${Math.round(value / 60_000)} min`;
}

/** RPO as the results table shows it: lost commits where measured, else the lag at the fault. */
export function formatRpo(measured: {
	lostCommits: number | null;
	lagBytes: number | null;
}): string {
	if (measured.lostCommits !== null)
		return measured.lostCommits === 0
			? '0 lost commits'
			: `${measured.lostCommits} lost commit${measured.lostCommits === 1 ? '' : 's'}`;
	if (measured.lagBytes !== null)
		return `${measured.lagBytes.toLocaleString('en-GB')} bytes behind`;
	return '—';
}

// ------------------------------------------------------------------ database failover

export interface DatabaseFailoverFacts {
	/** `YOAL_FEATURE_DB_AUTO_PROMOTE`. */
	autoPromoteFlag: boolean;
	/** `failover.enabled` in the cluster settings. */
	controllerEnabled: boolean;
	/** The automatic promotion path is installed on this control plane. */
	handlerInstalled: boolean;
	/** Whether every involved data node can fence itself, and why not. */
	selfFencing: { active: boolean; reason: string };
}

export interface DatabaseFailoverState {
	/** Never "On" unless a promotion would really happen automatically. */
	label: 'Manual' | 'Not available yet' | 'Automatic';
	tone: 'neutral' | 'warning' | 'success';
	reason: string;
}

/**
 * The honest automatic database failover state. With the flag on but no data node able to fence
 * itself, the controller only reports what it would promote: that reads "Not available yet" with
 * the reason, never as on. "Automatic" needs the promotion path installed and failover enabled.
 */
export function databaseFailoverState(
	facts: DatabaseFailoverFacts,
	database?: { automatic: boolean }
): DatabaseFailoverState {
	if (!facts.autoPromoteFlag)
		return {
			label: 'Manual',
			tone: 'neutral',
			reason: 'Automatic database failover is off. Promote a replica by hand.'
		};
	if (!facts.selfFencing.active)
		return {
			label: 'Not available yet',
			tone: 'warning',
			reason: `${facts.selfFencing.reason} Until then the controller only reports which replica it would promote; a person promotes it.`
		};
	if (!facts.handlerInstalled)
		return {
			label: 'Not available yet',
			tone: 'warning',
			reason:
				'The automatic promotion path is not installed on this control plane. Restart it to install the path; until then a person promotes.'
		};
	if (!facts.controllerEnabled)
		return {
			label: 'Manual',
			tone: 'neutral',
			reason:
				'The failover controller is off (failover.enabled is false), so nothing promotes automatically.'
		};
	if (database && !database.automatic)
		return {
			label: 'Manual',
			tone: 'neutral',
			reason: 'This database is not armed for automatic failover.'
		};
	return {
		label: 'Automatic',
		tone: 'success',
		reason: 'A lost primary is promoted automatically, within the controller’s limits.'
	};
}

/** What the status cards show, assembled by the page from its load data. */
export interface StatusCardsInput {
	profile: HaProfile;
	planes: HaPlanes;
	steering: { driver: string; stacked: string[]; flag: boolean };
	ingress: { nodes: number; ready: number; inRotation: number | null; setFlag: boolean };
	arbiter: { kind: string; detail: string; external: boolean };
	control: {
		flag: boolean;
		members: Array<{ name: string; role: string; canPromote: boolean; lagSeconds: number | null }>;
	};
	databases: Array<{
		id: string;
		name: string;
		durability: { configured: string; effective: string } | null;
		standbyRegion: string | null;
		automatic: boolean;
	}>;
	failover: DatabaseFailoverFacts;
	regionsFlag: boolean;
	/** `core.regions.view` from the page load (`GET /api/v1/ha/regions`'s body); null while `REGIONS` is off. */
	regions: RegionsView | null;
	recentDrills: Array<{
		id: string;
		at: number | string;
		label: string;
		status: string;
		detail: string | null;
	}>;
}

// ------------------------------------------------------------------ regions

/** What the Regions status card shows. Read-only: promoting a region is `yoal ha region promote`. */
export type RegionsCardState =
	| { kind: 'off'; reason: string }
	| { kind: 'loading' }
	| { kind: 'error'; message: string }
	| {
			kind: 'ready';
			view: RegionsView;
			/** The running promotion, else the last finished one, with each step's fence. */
			promotion: RegionPromotionView | null;
			promotionRunning: boolean;
			/** Conflicts, a promotion or notes to show below the cards. */
			hasDetail: boolean;
	  };

/**
 * The Regions card from the running control plane's `REGIONS` flag and `GET /api/v1/ha/regions`.
 * With the flag off (or the route reporting `enabled: false`) regions are not available yet, and
 * the card says why; an error from the route is shown as the server sent it.
 */
export function regionsCard(input: {
	flag: boolean;
	view: RegionsView | null | undefined;
	error?: unknown;
}): RegionsCardState {
	if (!input.flag || input.view?.enabled === false)
		return {
			kind: 'off',
			reason: `Not available yet: regions are off on this control plane. ${profileLabel['ha-dr']} needs YOAL_FEATURE_REGIONS=1.`
		};
	if (input.error)
		return {
			kind: 'error',
			message:
				input.error instanceof Error && input.error.message
					? input.error.message
					: 'Could not load regions.'
		};
	if (!input.view) return { kind: 'loading' };
	const view = input.view;
	const promotion = view.active ?? view.recent[0] ?? null;
	return {
		kind: 'ready',
		view,
		promotion,
		promotionRunning: view.active !== null,
		hasDetail: promotion !== null || view.conflicts.length > 0 || view.notes.length > 0
	};
}

// ------------------------------------------------------------------ admin actions

/** The word an admin types to rotate the CA. */
export const CA_ROTATE_CONFIRM = 'rotate';

export interface CaFacts {
	inUse: boolean;
	authorities: number;
	onPreviousCa: number;
}

/**
 * Whether **Rotate the CA** is offered and may be pressed. Hidden for anyone but a platform admin;
 * off while the CA is not in use, or while a node still holds a certificate the previous CA
 * signed (rotating again would cut it off), and until the confirmation word is typed.
 */
export function caRotateGate(
	ca: CaFacts | undefined,
	input: { isAdmin: boolean; typed: string }
): { visible: boolean; enabled: boolean; reason: string | null } {
	if (!input.isAdmin) return { visible: false, enabled: false, reason: null };
	if (!ca) return { visible: true, enabled: false, reason: 'The CA status has not loaded yet.' };
	if (!ca.inUse || ca.authorities === 0)
		return {
			visible: true,
			enabled: false,
			reason: 'There is no CA to rotate: nodes use it only while the endpoints gateway is on.'
		};
	if (ca.onPreviousCa > 0)
		return {
			visible: true,
			enabled: false,
			reason: `${ca.onPreviousCa} node${ca.onPreviousCa === 1 ? ' still holds a certificate' : 's still hold certificates'} from the previous CA. Rotating again would cut ${ca.onPreviousCa === 1 ? 'it' : 'them'} off from every peer; wait until each has renewed.`
		};
	if (input.typed.trim() !== CA_ROTATE_CONFIRM)
		return { visible: true, enabled: false, reason: `Type ${CA_ROTATE_CONFIRM} to confirm.` };
	return { visible: true, enabled: true, reason: null };
}

/** The word an admin types to move apps to their endpoints. */
export const MIGRATE_CONFIRM = 'move';

export interface MigrationFacts {
	gateway: boolean;
	projects: Array<{ status: 'will-move' | 'moved' | 'blocked' }>;
}

/** Whether **Move apps** is offered and may be pressed: admin only, with apps to move and the word typed. */
export function migrationGate(
	plan: MigrationFacts | undefined,
	input: { isAdmin: boolean; typed: string }
): { visible: boolean; enabled: boolean; reason: string | null } {
	if (!input.isAdmin) return { visible: false, enabled: false, reason: null };
	if (!plan) return { visible: true, enabled: false, reason: 'The dry run has not loaded yet.' };
	if (!plan.gateway)
		return {
			visible: true,
			enabled: false,
			reason: 'Turn on YOAL_FEATURE_ENDPOINTS_GATEWAY and YOAL_FEATURE_SERVICE_ENDPOINTS first.'
		};
	const moving = plan.projects.filter((item) => item.status === 'will-move').length;
	if (moving === 0) return { visible: true, enabled: false, reason: 'No app can move now.' };
	if (input.typed.trim() !== MIGRATE_CONFIRM)
		return { visible: true, enabled: false, reason: `Type ${MIGRATE_CONFIRM} to confirm.` };
	return { visible: true, enabled: true, reason: null };
}

/**
 * The apps an apply moves: the slugs the confirmed dry run lists as `will-move`, in its order.
 * Apply sends exactly these. Empty means there is nothing to apply (the server would read an empty
 * list as every app, so the page never sends one).
 */
export function migrationApplyProjects(
	plan: { projects: ReadonlyArray<{ slug: string; status: 'will-move' | 'moved' | 'blocked' }> } | undefined
): string[] {
	return (plan?.projects ?? []).filter((item) => item.status === 'will-move').map((item) => item.slug);
}
