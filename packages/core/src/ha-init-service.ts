import {
	HA_INIT_SETTINGS,
	featureEnvKey,
	haCheckPlane,
	haInitPlanesPlan,
	haInitRequestSchema,
	resolveHaInitTarget,
	type ClusterConfig,
	type FeatureName,
	type HaInitApplyView,
	type HaInitFacts,
	type HaInitPlanView,
	type HaInitRequest,
	type HaInitSettingChange,
	type HaInitSettingPath,
	type Principal,
} from '@yoal/contracts';
import { nodes as nodesTable } from '@yoal/db';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, ValidationError } from './errors.ts';
import { rolesFor } from './nodes.ts';

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Three-plane `yoal ha init` (HA-PLAN H27, §8, W14; HA-PLANES H29–H35).
 *
 * Accepts either a legacy `--profile single|ha|ha-dr` or explicit per-plane modes
 * (`workloads`, `agent`, `controlPlane`). Each plane manages only its own flags, settings,
 * required preflight checks and reversal ledger, so Workloads HA + Agent HA can run cleanly
 * alongside `controlPlane: single` without requiring `CONTROL_STANDBY` or a second control node.
 */
export class HaInitService {
	constructor(private readonly ctx: CoreContext) {}

	plan(principal: Principal, input: HaInitRequest): HaInitPlanView {
		if (!this.ctx.platformIam.allows(principal, 'platform:ha'))
			throw new CoreError('forbidden', 'High availability is for platform operators and admins.', 403);
		const parsed = haInitRequestSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError('Invalid ha init request.', parsed.error.issues);
		const { profile, planes: requestedPlanes, answers } = parsed.data;
		const config = this.ctx.cluster.get();
		const target = resolveHaInitTarget({ profile, planes: requestedPlanes }, config.ha.planes);
		let plan = haInitPlanesPlan(target.planes, answers, {
			...this.#facts(config),
			currentPlanes: config.ha.planes,
			targetedPlanes: target.targetedPlanes,
		});
		const preflight = this.ctx.haDoctor.preflight(principal, plan.profile, {
			answers,
			planes: plan.planes,
			turningOff: plan.turningOff,
		});
		const turningOffWorkloads = plan.turningOff.includes('workloads');
		const turningOffSet = new Set(plan.turningOff);
		const allSingle =
			plan.planes.workloads === 'single' &&
			plan.planes.agent === 'standard' &&
			plan.planes.controlPlane === 'single';
		// Turning Workloads off puts steering back to direct in the same write, so a non-writing
		// steering dependent strands nothing; a driver that wrote at a provider is withdrawn first.
		const steeringWrites = this.ctx.haDoctor.steeringWrites();
		const excused = (check: (typeof preflight.checks)[number]) =>
			turningOffWorkloads &&
			!steeringWrites &&
			check.id === 'ha-dependents' &&
			check.subject?.kind === 'platform' &&
			(plan.cluster.steering?.driver ?? config.steering.driver) === 'direct' &&
			(plan.cluster.steering?.stacked ?? config.steering.stacked).length === 0;
		const relevantDependent = (check: (typeof preflight.checks)[number]) =>
			check.id === 'ha-dependents' && (allSingle || turningOffSet.has(haCheckPlane(check)));
		const dependentsBlock =
			plan.turningOff.length > 0 &&
			preflight.checks.some((check) => relevantDependent(check) && check.status === 'fail' && !excused(check));

		if (turningOffWorkloads && (config.steering.driver !== 'direct' || config.steering.stacked.length > 0)) {
			plan = {
				...plan,
				notes: [
					...plan.notes,
					'Steering back to direct does not remove what a driver put at the provider (a keepalived VIP, DNS records, a balancer pool or webhook target): withdraw it by hand.',
				],
			};
		}
		if (dependentsBlock) {
			// The =0 lines come last: turning a flag off while something still depends on it strands it.
			const keptFlags = plan.flags.filter((flag) => flag.value || !turningOffSet.has(flag.plane));
			plan = {
				...plan,
				flags: keptFlags,
				envLines: keptFlags.length > 0 ? [...keptFlags.map((flag) => flag.env), '# on every control-plane host, then restart its control plane: systemctl restart yoal-control-plane'] : [],
				notes: [
					...plan.notes,
					'The YOAL_FEATURE_*=0 lines are shown once nothing depends on an HA feature in that plane; clear each refusal below first.',
				],
			};
		}

		const flagsToChange = plan.flags.filter((flag) => featureEnabled(this.ctx.config, flag.name as FeatureName) !== flag.value);
		const settingsToChange = plan.settings.filter((setting) => !same(valueAt(config, setting.path), setting.value));

		const blockers: string[] = [];
		for (const id of plan.unanswered) blockers.push(`Answer the ${id} question (--${id === 'standbyRegion' ? 'standby-region' : id}).`);
		if (flagsToChange.length > 0)
			blockers.push(
				`Turn ${flagsToChange.every((flag) => !flag.value) ? 'off' : 'on'} ${flagsToChange.map((flag) => flag.env).join(', ')} (Platform → Environment → Switches, or the setup's Turn on step)${plan.planes.controlPlane === 'ha' ? '; standby control planes take them from the primary' : ''}.`,
			);
		for (const id of plan.preflight) {
			const entries =
				id === 'ha-dependents'
					? preflight.checks.filter((check) => relevantDependent(check))
					: preflight.checks.filter((check) => check.id === id);
			if (entries.length === 0) {
				if (id === 'ha-dependents' && !allSingle) continue;
				blockers.push(`The ${id} check did not run.`);
				continue;
			}
			for (const check of entries) {
				if (check.status === 'pass' || check.status === 'warn') continue;
				if (excused(check)) continue;
				const why = check.status === 'skip' ? `not checked: ${check.evidence[0] ?? 'no reason given'}` : (check.fix?.value ?? check.evidence[0] ?? '');
				blockers.push(`${check.title}: ${why}`);
			}
		}
		return {
			plan,
			flagsToChange,
			settingsToChange,
			preflight,
			ready: blockers.length === 0 && settingsToChange.length > 0,
			blockers,
		};
	}

	async apply(principal: Principal, input: HaInitRequest): Promise<HaInitApplyView> {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError('forbidden', 'Only a platform admin role signed in to the dashboard can apply an HA profile.', 403);
		await this.ctx.haDoctor.probeArbiter();
		const view = this.plan(principal, input);
		const { plan } = view;
		if (view.blockers.length > 0) {
			const lines = view.flagsToChange.length > 0 ? ` yoal.env lines:\n${view.flagsToChange.map((flag) => flag.env).join('\n')}` : '';
			throw new ConflictError(`The HA plan is refused: ${view.blockers.join(' ')}${lines}`, view.blockers);
		}
		if (view.settingsToChange.length === 0) return { profile: plan.profile, planes: plan.planes, applied: [], auditId: null };
		// D451: what a revert writes back, read before the change: each setting's old value and the
		// HA section as it was. The smoke test starts once the new settings are in.
		const before = this.ctx.cluster.get();
		const revertCluster: Record<string, Record<string, unknown>> = {
			ha: { profile: before.ha.profile, planes: before.ha.planes, applied: before.ha.applied ?? null, appliedByPlane: before.ha.appliedByPlane },
		};
		for (const setting of view.settingsToChange) {
			const [section, ...rest] = setting.path.split('.');
			if (!section || rest.length !== 1) continue;
			revertCluster[section] = { ...(revertCluster[section] ?? {}), [rest[0]!]: valueAt(before, setting.path) };
		}
		this.ctx.cluster.update(principal, plan.cluster);
		this.ctx.audit.record({
			principal,
			action: 'ha.init',
			resource: 'platform',
			resourceId: 'ha',
			args: {
				profile: plan.profile,
				planes: plan.planes,
				targetedPlanes: plan.targetedPlanes,
				settings: Object.fromEntries(view.settingsToChange.map((setting) => [setting.path, setting.value])),
				flags: plan.flags.map((flag) => `${featureEnvKey(flag.name as FeatureName)}=${flag.value ? 1 : 0}`),
			},
			result: 'ok',
		});
		const audit = this.ctx.sqlite
			.query<{ id: string }, []>("SELECT id FROM audit_log WHERE action = 'ha.init' ORDER BY rowid DESC LIMIT 1")
			.get();
		const verification = this.ctx.haVerify?.start(principal, {
			kind: 'profile',
			cluster: revertCluster,
			summary: `Put back ${view.settingsToChange.map((setting) => setting.path).join(', ')} and the HA profile (${before.ha.profile}).`,
		});
		return {
			profile: plan.profile,
			planes: plan.planes,
			applied: view.settingsToChange as HaInitSettingChange[],
			auditId: audit?.id ?? null,
			...(verification ? { verificationId: verification.id } : {}),
		};
	}

	#facts(config: ClusterConfig): HaInitFacts {
		const rows = this.ctx.db.select().from(nodesTable).all();
		const controlId = this.ctx.config.controlNodeId ?? this.ctx.config.edgeNodeId ?? null;
		const control = rows.find((row) => row.id === controlId) ?? rows.find((row) => rolesFor(row).includes('control'));
		const home = control?.region ?? 'default';
		const otherRegions = [
			...new Set(rows.filter((row) => row.status === 'online' && row.region !== home && rolesFor(row).includes('data')).map((row) => row.region)),
		];
		const settings = Object.fromEntries(HA_INIT_SETTINGS.map((path) => [path, valueAt(config, path)])) as HaInitFacts['settings'];
		return {
			otherRegions,
			settings,
			applied: config.ha.applied,
			appliedByPlane: config.ha.appliedByPlane,
			currentPlanes: config.ha.planes,
		};
	}
}

/** `section.key` or `section.nested.key` of the cluster config. */
function valueAt(config: ClusterConfig, path: string | HaInitSettingPath): unknown {
	let current: unknown = config;
	for (const part of path.split('.')) {
		if (!current || typeof current !== 'object') return undefined;
		current = (current as Record<string, unknown>)[part];
	}
	return current;
}
