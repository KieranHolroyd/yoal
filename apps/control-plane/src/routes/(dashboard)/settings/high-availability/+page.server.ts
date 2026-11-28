import { error, fail } from '@sveltejs/kit';
import {
	HA_DRILL_CATALOGUE,
	HA_INIT_FLAGS,
	featureEnvKey,
	haInitAnswersSchema,
	haInitSteeringDrivers,
	haProfiles,
	projectHaTargetInputSchema,
	systemToggleChanges,
	type FeatureName,
	type HaProfile,
	type NodeRole,
	type Principal
} from '@yoal/contracts';
import { features } from '#lib/server/config.js';
import { core } from '#lib/server/core.js';
import { canConfigurePlatform } from '#lib/server/platform-config.js';
import { failStatus, formString, toFormFailure } from '../../_lib/errors.js';
import { createJoinCommand, parseRoles } from '../../nodes/_join.server.js';
import { configState, queueConfig } from '../_platform.server.js';
import { policyState, savePolicies } from '../_lib/policies.server.js';
import { HA_MEMBER_ROLES, turnOnGate, type SetupMachine } from './_lib/ha-setup.js';
import type { Actions, PageServerLoad } from './$types';

/** The flags the guided setup and the drill catalogue read: every flag a profile sets or a drill needs. */
const HA_PAGE_FLAGS: readonly FeatureName[] = [...new Set<FeatureName>([...HA_INIT_FLAGS, ...HA_DRILL_CATALOGUE.flatMap((entry) => entry.flags)])];

export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal;
	if (!principal || !core.ctx.platformIam.allows(principal, 'platform:ha'))
		error(403, 'High availability is for platform operators and admins.');
	const failover = core.failover.status(principal);
	// Durability is read per org; a database in another org shows without it.
	const durability = new Map(
		core.databases.list(principal).map((database) => [database.id, { configured: database.durability.configured, effective: database.durability.effective, standbyRegion: database.standbyRegion }])
	);
	return {
		...policyState(),
		/** The setup's own facts: machines, which drivers this build runs, and the settings helper. */
		setup: {
			machines: setupMachines(principal),
			/** A driver in the contract that this build cannot run yet is offered as unavailable. */
			steeringAvailable: Object.fromEntries(
				haInitSteeringDrivers.map((kind) => {
					try {
						core.ctx.steering.driver(kind);
						return [kind, true];
					} catch {
						return [kind, false];
					}
				})
			) as Record<string, boolean>,
			/** Turning features on from here uses the same helper as Settings → System. */
			canTurnOn: canConfigurePlatform(principal),
			config: configState(),
			/** Changing machines and issuing join commands is `platform:nodes` work, as `NodeService` checks it. */
			canEditMachines: core.ctx.platformIam.allows(principal, 'platform:nodes'),
			controlHosts: (failover.controlPlane ?? []).length
		},
		status: core.ingress.status(principal),
		failover,
		/** The running control plane's flags, for the setup and drill gates (they are read from yoal.env at start). */
		flags: Object.fromEntries(HA_PAGE_FLAGS.map((name) => [name, features[name]])) as Partial<Record<FeatureName, boolean>>,
		/** `steering` from the cluster settings: what `ha init` and blueprints write. */
		steering: core.cluster.get().steering,
		/** The honest automatic database failover state (report-only until nodes can fence themselves). */
		databaseFailover: {
			autoPromoteFlag: features.DB_AUTO_PROMOTE,
			controllerEnabled: failover.enabled,
			handlerInstalled: failover.databaseHandler,
			selfFencing: core.databaseReplicas.selfFencing()
		},
		databaseDurability: Object.fromEntries(failover.databases.map((database) => [database.id, durability.get(database.id) ?? null])),
		/** The profile and platform-dependency preflight (HA-PLAN H27/H28, W12). */
		ha: core.ha.view(principal),
		/** W15: declared versus effective levels, the failover/drill timeline and outside-in probes. */
		targets: core.slos.targets(principal),
		/** Projects the signed-in operator may edit (their org); the fleet table stays read-only. */
		editableSlugs: core.projects.list(principal).map((project) => project.slug),
		timeline: core.slos.timeline(principal, { limit: 50 }),
		probers: core.externalProber.list(principal),
		/** Node offline drills: running, recent and which nodes may be drilled (D235). */
		drills: core.nodeDrills.view(principal),
		/** Regions (HA-PLAN H26), read-only; null while YOAL_FEATURE_REGIONS is off. */
		regions: core.regions.enabled() ? core.regions.view(principal) : null,
		/** The policy editor writes platform settings, which is admin-only. */
		canEditPolicies: core.ctx.platformIam.canAdminister(principal)
	};
};

function failure(cause: unknown) {
	return fail(failStatus(cause), toFormFailure(cause));
}

/**
 * The machines the setup shows, the control plane's own first. Listing nodes is `platform:read`;
 * an HA operator without it gets null and still sees the checks, which name the same shortfalls.
 */
function setupMachines(principal: Principal): SetupMachine[] | null {
	try {
		return core.nodes
			.list(principal)
			.map((node) => ({
				id: node.id,
				name: node.name,
				status: node.status,
				online: node.status === 'online',
				zone: node.zone,
				roles: node.roles,
				edge: node.mode === 'edge'
			}))
			.sort((a, b) => Number(b.edge) - Number(a.edge) || a.name.localeCompare(b.name));
	} catch {
		return null;
	}
}

/** The profile and answers a setup form carries; answers arrive as the JSON the plan was made with. */
function setupRequest(data: FormData): { profile: HaProfile; answers: ReturnType<typeof haInitAnswersSchema.parse> } | null {
	const profile = formString(data, 'profile');
	if (!haProfiles.includes(profile as HaProfile)) return null;
	try {
		const answers = haInitAnswersSchema.safeParse(JSON.parse(formString(data, 'answers') || '{}'));
		return answers.success ? { profile: profile as HaProfile, answers: answers.data } : null;
	} catch {
		return null;
	}
}

/** The ingress driver and hold-downs are platform policies, edited here. */
export const actions: Actions = {
	savePolicies,
	/**
	 * The setup's Turn on step: set the feature flags the chosen profile still needs in `yoal.env`
	 * and restart the control plane. It is the same `configure` request Settings → System queues
	 * for the same keys (docs/OPS.md §4.3); `ha init` itself still never writes a flag. A second
	 * control-plane host keeps its own `yoal.env`, and the `flags-consistent` check names it.
	 * Refused while the arbiter check does not pass and the plan turns `CONTROL_STANDBY` on.
	 */
	enableFeatures: async ({ request, locals }) => {
		const principal = locals.principal!;
		const input = setupRequest(await request.formData());
		if (!input) return fail(400, { message: 'Choose a profile first.' });
		let flags;
		try {
			core.haInit.plan(principal, input); // permission first, before the probe writes
			await core.haDoctor.probeArbiter();
			const view = core.haInit.plan(principal, input);
			// Never turn the control-plane standby on before the arbiter works: it would refuse
			// every change, this dashboard's included (`turnOnGate`).
			const gate = turnOnGate(view);
			if (!gate.enabled) return fail(409, { message: gate.reason ?? 'Finish Shared storage first.' });
			flags = view.flagsToChange;
		} catch (cause) {
			return failure(cause);
		}
		if (flags.length === 0)
			return fail(400, { message: 'The running control plane already has these features.' });
		const { set, unset } = systemToggleChanges(
			Object.fromEntries(flags.map((flag) => [featureEnvKey(flag.name as FeatureName), flag.value])),
			process.env
		);
		if (Object.keys(set).length + unset.length === 0)
			return fail(409, {
				message:
					'yoal.env already holds these lines, but the running control plane has not read them. Restart it: systemctl restart yoal-control-plane.'
			});
		const on = flags.every((flag) => flag.value);
		return queueConfig(
			locals,
			{ action: 'configure', section: 'system', set: set as Record<string, string>, unset },
			`Turning ${flags.length} ${flags.length === 1 ? 'feature' : 'features'} ${on ? 'on' : 'off'}. The dashboard restarts for a few seconds.`
		);
	},
	/** The setup's Machines step: make a node a full HA member, or move it to another zone. */
	setMachine: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		const zone = formString(data, 'zone');
		try {
			// Listing checks the caller may read nodes before anything says whether this one exists.
			const node = core.nodes.list(principal).find((item) => item.id === nodeId);
			if (!node) return fail(404, { message: 'That machine is not enrolled any more.' });
			const patch: { roles?: NodeRole[]; zone?: string } = {};
			if (data.has('member')) patch.roles = [...new Set<NodeRole>([...node.roles, ...HA_MEMBER_ROLES])];
			if (zone && zone !== node.zone) patch.zone = zone;
			if (!patch.roles && !patch.zone) return fail(400, { message: 'Nothing to change.' });
			const updated = core.nodes.update(principal, nodeId, patch);
			return {
				success: `${updated.name}: ${[patch.roles ? 'now a full member' : '', patch.zone ? `in zone ${updated.zone}` : ''].filter(Boolean).join(', ')}.`
			};
		} catch (cause) {
			return failure(cause);
		}
	},
	/** The setup's Machines step: a one-time join command for a new member. */
	joinCommand: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			const join = createJoinCommand(principal, {
				networkMode: 'yoal',
				roles: parseRoles(data.getAll('roles')),
				zone: formString(data, 'zone'),
				name: formString(data, 'name')
			});
			return { success: 'Join command created. It works once and expires in one hour.', command: join.command, expiresAt: join.expiresAt };
		} catch (cause) {
			return failure(cause);
		}
	},
	/** Disaster drill: take a random (or named) node off the control plane for a while (D235). */
	startDrill: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const node = formString(data, 'node');
		try {
			// The typed confirmation is checked on the server, not only in the dialog (HA-PLAN §10).
			const drill = core.haDrills.startNodeDrill(principal, {
				...(node ? { node } : {}),
				durationSeconds: Number(formString(data, 'durationSeconds')),
				includeControlNode: formString(data, 'includeControlNode') === 'true',
				confirm: formString(data, 'confirm')
			});
			return {
				success: `Drill started: ${drill.nodeName} is going offline for ${Math.round(drill.durationSeconds / 60)} min${drill.random ? ' (picked at random)' : ''}.`
			};
		} catch (cause) {
			return failure(cause);
		}
	},
	cancelDrill: async ({ request, locals }) => {
		const principal = locals.principal!;
		try {
			const drill = core.nodeDrills.cancel(principal, formString(await request.formData(), 'id'));
			return { success: `Drill on ${drill.nodeName} ended; it comes back within about 5 s.` };
		} catch (cause) {
			return failure(cause);
		}
	},
	/** W15: declare the HA level a project says it needs; an empty value clears the declaration. */
	saveHaTarget: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const slug = formString(data, 'slug');
		const raw = formString(data, 'target');
		try {
			const target = raw === '' ? null : raw;
			const view = core.slos.setHaTarget(principal, slug, projectHaTargetInputSchema.parse({ target }));
			return { success: `Saved: ${view.name} declares ${view.declared ?? 'no target'} and is ${view.effective ?? 'unplaced'}.` };
		} catch (cause) {
			return failure(cause);
		}
	},
	registerProber: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			const name = formString(data, 'name');
			const intervalSeconds = Number(formString(data, 'intervalSeconds') || 60);
			const installId = formString(data, 'installId') || null;
			const registration = core.externalProber.register(principal, { name, installId, intervalSeconds });
			return {
				success: `Prober registered. Copy the token now: it is not shown again.`,
				proberToken: registration.token,
				proberName: registration.prober.name
			};
		} catch (cause) {
			return failure(cause);
		}
	},
	revokeProber: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			const prober = core.externalProber.revoke(principal, formString(data, 'proberId'));
			return { success: `${prober.name} revoked; its next report is refused.` };
		} catch (cause) {
			return failure(cause);
		}
	},
	moveDependency: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			if (data.has('identityNode')) {
				const node = formString(data, 'identityNode');
				await core.ha.move(principal, { identityNode: node === '' ? null : node });
				return { success: node ? 'Identity moved.' : 'Identity placement returned to automatic.' };
			}
			if (data.has('mailNode')) {
				const node = formString(data, 'mailNode');
				await core.ha.move(principal, { mailNode: node === '' ? null : node });
				return { success: node ? 'Mail node moved.' : 'Mail node cleared.' };
			}
			return fail(400, { message: 'Choose identity or mail.' });
		} catch (cause) {
			return failure(cause);
		}
	}
};
