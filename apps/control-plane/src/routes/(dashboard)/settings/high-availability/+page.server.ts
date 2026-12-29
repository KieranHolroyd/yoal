import { error, fail } from '@sveltejs/kit';
import {
	HA_DRILL_CATALOGUE,
	HA_INIT_FLAGS,
	INGRESS_HEALTH_PATH,
	INGRESS_HEALTH_PORT,
	PLATFORM_OBJECT_STORE_ENV,
	PLATFORM_OBJECT_STORE_KINDS,
	PLATFORM_OBJECT_STORE_SECRET_KEYS,
	parsePlatformObjectStoreKind,
	validateGcsServiceAccount,
	validatePlatformConfigValue,
	type PlatformConfigKey,
	type PlatformObjectStoreKind,
	haInitAnswersSchema,
	haInitSteeringDrivers,
	haPlanesUpdateSchema,
	haProfiles,
	projectHaTargetInputSchema,
	type FeatureName,
	type HaPlanesUpdate,
	type HaProfile,
	type NodeRole,
	type Principal
} from '@yoal/contracts';
import { features } from '#lib/server/config.js';
import { SteeringOperatorSettings } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { canConfigurePlatform } from '#lib/server/platform-config.js';
import {
	failStatus,
	formBoolean,
	formRawString,
	formString,
	toFormFailure
} from '../../_lib/errors.js';
import { createJoinCommand, parseRoles } from '../../nodes/_join.server.js';
import { configState, queueConfig } from '../_platform.server.js';
import { policyState, savePolicies } from '../_lib/policies.server.js';
import {
	HA_MEMBER_ROLES,
	HA_WORKLOAD_ROLES,
	type BalancerTargets,
	type SetupMachine
} from './_lib/ha-setup.js';
import { planHaFeatureChange } from '#lib/server/ha-turn-on.js';
import {
	latestVerification,
	revertVerification,
	startFlagsVerification
} from '#lib/server/ha-verify.js';
import type { Actions, PageServerLoad } from './$types';

/** The flags the guided setup and the drill catalogue read: every flag a profile sets or a drill needs. */
const HA_PAGE_FLAGS: readonly FeatureName[] = [
	...new Set<FeatureName>([...HA_INIT_FLAGS, ...HA_DRILL_CATALOGUE.flatMap((entry) => entry.flags)])
];

export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal;
	if (!principal || !core.ctx.platformIam.allows(principal, 'platform:ha'))
		error(403, 'High availability is for platform operators and admins.');
	const failover = core.failover.status(principal);
	// Durability is read per org; a database in another org shows without it.
	const durability = new Map(
		core.databases
			.list(principal)
			.map((database) => [
				database.id,
				{
					configured: database.durability.configured,
					effective: database.durability.effective,
					standbyRegion: database.standbyRegion
				}
			])
	);
	const machines = setupMachines(principal);
	return {
		...policyState(),
		/** The setup's own facts: machines, which drivers this build runs, and the settings helper. */
		setup: {
			machines,
			/** The origins and probe for `external-lb`; null without `platform:read`, like the machines. */
			balancer: machines ? balancerTargets() : null,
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
			/** Turning features on from here uses the same helper as System → Environment → Switches. */
			canTurnOn: canConfigurePlatform(principal),
			config: configState(),
			/** Changing machines and issuing join commands is `platform:nodes` work, as `NodeService` checks it. */
			canEditMachines: core.ctx.platformIam.allows(principal, 'platform:nodes'),
			controlHosts: (failover.controlPlane ?? []).length
		},
		status: core.ingress.status(principal),
		/** The last post-apply smoke test (D451): checks, outcome and a revert when it failed. */
		verification: latestVerification(principal),
		failover,
		/** The running control plane's flags, for the setup and drill gates (they are read from yoal.env at start). */
		flags: Object.fromEntries(HA_PAGE_FLAGS.map((name) => [name, features[name]])) as Partial<
			Record<FeatureName, boolean>
		>,
		/** `steering` from the cluster settings: what `ha init` and blueprints write. */
		steering: core.cluster.get().steering,
		/** The honest automatic database failover state (report-only until nodes can fence themselves). */
		databaseFailover: {
			autoPromoteFlag: features.DB_AUTO_PROMOTE,
			controllerEnabled: failover.enabled,
			handlerInstalled: failover.databaseHandler,
			selfFencing: core.databaseReplicas.selfFencing()
		},
		databaseDurability: Object.fromEntries(
			failover.databases.map((database) => [database.id, durability.get(database.id) ?? null])
		),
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
		canEditPolicies: core.ctx.platformIam.canAdminister(principal),
		/** The platform object store, as this control plane runs it (secrets: set or not, never the value). */
		objectStore: objectStoreView(),
		/** The `vip`, `webhook` and `dns-failover` drivers' settings (database, not yoal.env). */
		steeringSettings: new SteeringOperatorSettings(core.ctx).view(principal)
	};
};

function objectStoreView() {
	const kind = parsePlatformObjectStoreKind(process.env.YOAL_OBJECT_STORE) ?? 'local';
	const values: Record<string, string> = {};
	const secretsSet: string[] = [];
	for (const keys of Object.values(PLATFORM_OBJECT_STORE_ENV))
		for (const key of keys as readonly string[]) {
			const value = process.env[key];
			if (!value) continue;
			if (PLATFORM_OBJECT_STORE_SECRET_KEYS.has(key)) secretsSet.push(key);
			else values[key] = value;
		}
	return {
		kind,
		kinds: [...PLATFORM_OBJECT_STORE_KINDS],
		values,
		secretsSet,
		gcsKeySaved: Boolean(process.env.YOAL_GCS_CREDENTIALS_FILE)
	};
}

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

/**
 * What an operator types into their balancer for `external-lb`: every machine steering offers
 * traffic to, at the address the other machines reach it on (the one `dns-failover` publishes),
 * and the health probe the agents serve. Yoal records no separate internet address, so a private
 * address here means the balancer must sit on that network or be given the public IP by hand.
 */
function balancerTargets(): BalancerTargets {
	const settings = core.cluster.get().ingress;
	return {
		nodes: core.ctx.steering
			.driverContext()
			.nodes()
			.filter((node) => node.ingress)
			.map((node) => ({
				id: node.id,
				name: node.name,
				zone: node.zone,
				status: node.status,
				address: node.address ?? null,
				capable: node.capable
			}))
			.sort((a, b) => a.name.localeCompare(b.name)),
		healthPath: INGRESS_HEALTH_PATH,
		healthPort: settings.healthPort ?? INGRESS_HEALTH_PORT,
		proxyProtocol: settings.proxyProtocol
	};
}

/** The planes/profile and answers a setup form carries; answers arrive as the JSON the plan was made with. */
function setupRequest(
	data: FormData
): {
	profile?: HaProfile;
	planes?: HaPlanesUpdate;
	answers: ReturnType<typeof haInitAnswersSchema.parse>;
} | null {
	const rawPlanes = formString(data, 'planes');
	const profile = formString(data, 'profile');
	let planes: HaPlanesUpdate | undefined;
	if (rawPlanes) {
		try {
			const parsed = haPlanesUpdateSchema.safeParse(JSON.parse(rawPlanes));
			if (!parsed.success) return null;
			if (Object.keys(parsed.data).length > 0) planes = parsed.data;
		} catch {
			return null;
		}
	}
	if (!planes && !haProfiles.includes(profile as HaProfile)) return null;
	try {
		const answers = haInitAnswersSchema.safeParse(JSON.parse(formString(data, 'answers') || '{}'));
		return answers.success
			? { ...(planes ? { planes } : { profile: profile as HaProfile }), answers: answers.data }
			: null;
	} catch {
		return null;
	}
}

/** The ingress driver and hold-downs are platform policies, edited here. */
export const actions: Actions = {
	savePolicies,
	/**
	 * Switch the platform object store (HA-PLAN W3): the root helper tests the new store, copies
	 * every object into it when asked, then writes yoal.env and restarts, reverting if the control
	 * plane does not come up (docs/OPS.md §4.3).
	 */
	saveObjectStore: async ({ request, locals }) => {
		const data = await request.formData();
		const kind = parsePlatformObjectStoreKind(
			formString(data, 'kind')
		) as PlatformObjectStoreKind | null;
		if (!kind) return fail(400, { message: 'Pick a store.' });
		const set: Record<string, string> = {};
		const fieldErrors: Record<string, string> = {};
		const keys =
			kind === 'local'
				? []
				: (PLATFORM_OBJECT_STORE_ENV[kind] as readonly string[]).filter(
						(key) => key !== 'YOAL_GCS_CREDENTIALS_FILE'
					);
		for (const key of keys) {
			const secret = PLATFORM_OBJECT_STORE_SECRET_KEYS.has(key);
			const value = secret ? formRawString(data, key) : formString(data, key);
			if (!value) continue;
			const problem = validatePlatformConfigValue(key as PlatformConfigKey, value);
			if (problem) fieldErrors[key] = `${key} ${problem}.`;
			else set[key] = value;
		}
		const has = (key: string) =>
			Boolean(set[key] || (PLATFORM_OBJECT_STORE_SECRET_KEYS.has(key) && process.env[key]));
		const need = (key: string, label: string) => {
			if (!has(key)) fieldErrors[key] = `${label} is required.`;
		};
		if (kind === 'r2') {
			need('R2_BUCKET', 'The bucket');
			need('R2_ACCESS_KEY_ID', 'The access key ID');
			need('R2_SECRET_ACCESS_KEY', 'The secret access key');
			if (!has('R2_ACCOUNT_ID') && !has('R2_ENDPOINT'))
				fieldErrors.R2_ENDPOINT =
					'Give the Cloudflare account ID (R2) or the endpoint of another S3 store.';
		}
		if (kind === 'azure') {
			need('YOAL_AZURE_ACCOUNT', 'The storage account');
			need('YOAL_AZURE_CONTAINER', 'The container');
			if (!has('YOAL_AZURE_ACCOUNT_KEY') && !has('YOAL_AZURE_SAS_TOKEN'))
				fieldErrors.YOAL_AZURE_ACCOUNT_KEY = 'Give the account key or a SAS token.';
		}
		const gcsCredentials = formRawString(data, 'gcsCredentials').trim();
		if (kind === 'gcs') {
			need('YOAL_GCS_BUCKET', 'The bucket');
			if (gcsCredentials) {
				const problem = validateGcsServiceAccount(gcsCredentials);
				if (problem) fieldErrors.gcsCredentials = `The key file ${problem}.`;
			} else if (!process.env.YOAL_GCS_CREDENTIALS_FILE)
				fieldErrors.gcsCredentials = 'Upload the service-account key file.';
		}
		if (Object.keys(fieldErrors).length)
			return fail(400, { message: Object.values(fieldErrors)[0], fieldErrors });
		return queueConfig(
			locals,
			{
				action: 'object-store',
				kind,
				set,
				copy: formBoolean(data, 'copy'),
				...(kind === 'gcs' && gcsCredentials ? { gcsCredentials } : {})
			},
			formBoolean(data, 'copy')
				? 'Testing the new store and copying every object into it. The control plane restarts on it afterwards; this can take a while for a large store.'
				: 'Testing the new store. The control plane restarts on it afterwards.'
		);
	},
	saveVip: async ({ request, locals }) => {
		const data = await request.formData();
		try {
			new SteeringOperatorSettings(core.ctx).saveVip(locals.principal!, {
				address: formString(data, 'address'),
				interface: formString(data, 'interface') || 'eth0',
				routerId: Number(formString(data, 'routerId') || 51),
				advertInterval: Number(formString(data, 'advertInterval') || 1),
				authPass: formRawString(data, 'authPass') || undefined,
				preferredNodeId: formString(data, 'preferredNodeId') || null
			});
		} catch (cause) {
			return failure(cause);
		}
		return {
			success:
				'Saved the floating address. Every node’s helper picks it up at the next steering pass.'
		};
	},
	saveWebhook: async ({ request, locals }) => {
		const data = await request.formData();
		try {
			new SteeringOperatorSettings(core.ctx).saveWebhook(locals.principal!, {
				url: formString(data, 'url'),
				secret: formRawString(data, 'secret') || undefined,
				allowHosts: formString(data, 'allowHosts').split(/[\s,]+/),
				allowPrivateNetwork: formBoolean(data, 'allowPrivateNetwork')
			});
		} catch (cause) {
			return failure(cause);
		}
		return { success: 'Saved the steering webhook.' };
	},
	saveDnsFailover: async ({ request, locals }) => {
		const data = await request.formData();
		try {
			new SteeringOperatorSettings(core.ctx).saveDnsFailover(locals.principal!, {
				proxied: formBoolean(data, 'proxied'),
				ttlSeconds: Number(formString(data, 'ttlSeconds') || 60)
			});
		} catch (cause) {
			return failure(cause);
		}
		return { success: 'Saved the DNS failover records’ settings.' };
	},
	clearSteering: async ({ request, locals }) => {
		const data = await request.formData();
		const driver = formString(data, 'driver');
		if (driver !== 'vip' && driver !== 'webhook' && driver !== 'dns-failover')
			return fail(400, { message: 'Unknown driver.' });
		try {
			new SteeringOperatorSettings(core.ctx).clear(locals.principal!, driver);
		} catch (cause) {
			return failure(cause);
		}
		return { success: 'Removed the saved settings.' };
	},
	/**
	 * The setup's Turn on step: set the feature flags the chosen profile still needs in `yoal.env`
	 * and restart the control plane. It is the same `configure` request System → Environment → Switches queues
	 * for the same keys (docs/OPS.md §4.3); `HaInitService` itself never writes a flag, and
	 * `yoal ha init` reaches this same request through `POST /api/v1/ha/apply-flags` (D301). A second
	 * control-plane host keeps its own `yoal.env`, and the `flags-consistent` check names it.
	 * Refused while the arbiter check does not pass and the plan turns `CONTROL_STANDBY` on.
	 */
	enableFeatures: async ({ request, locals }) => {
		const principal = locals.principal!;
		const input = setupRequest(await request.formData());
		if (!input) return fail(400, { message: 'Choose a profile first.' });
		let change;
		try {
			// Shared with `POST /api/v1/ha/apply-flags`, which `yoal ha init` calls (D301).
			change = await planHaFeatureChange(principal, input);
		} catch (cause) {
			return failure(cause);
		}
		if (!change.ok) return fail(change.status, { message: change.message });
		const queued = queueConfig(
			locals,
			{ action: 'configure', section: 'system', set: change.set, unset: change.unset },
			change.message
		);
		// The post-apply smoke test (D451) runs across the restart; the page shows it.
		if ('success' in queued) startFlagsVerification(principal, change);
		return queued;
	},
	/** Revert a change whose post-apply checks failed (D451). */
	revertHaChange: async ({ request, locals }) => {
		const principal = locals.principal!;
		const id = formString(await request.formData(), 'id');
		try {
			const outcome = revertVerification(principal, id);
			if (!outcome.ok) return fail(outcome.status, { message: outcome.message });
			return { success: outcome.message };
		} catch (cause) {
			return failure(cause);
		}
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
			if (data.has('member'))
				patch.roles = [...new Set<NodeRole>([...node.roles, ...HA_MEMBER_ROLES])];
			else if (data.has('workloads'))
				patch.roles = [...new Set<NodeRole>([...node.roles, ...HA_WORKLOAD_ROLES])];
			else if (data.has('control'))
				patch.roles = [...new Set<NodeRole>([...node.roles, 'control'])];
			if (zone && zone !== node.zone) patch.zone = zone;
			if (!patch.roles && !patch.zone) return fail(400, { message: 'Nothing to change.' });
			const updated = core.nodes.update(principal, nodeId, patch);
			const roleNote = data.has('member')
				? 'now a full member'
				: data.has('workloads')
					? 'now a workload member'
					: data.has('control')
						? 'added control role'
						: '';
			return {
				success: `${updated.name}: ${[roleNote, patch.zone ? `in zone ${updated.zone}` : ''].filter(Boolean).join(', ')}.`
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
			return {
				success: 'Join command created. It works once and expires in one hour.',
				command: join.command,
				expiresAt: join.expiresAt
			};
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
			const view = core.slos.setHaTarget(
				principal,
				slug,
				projectHaTargetInputSchema.parse({ target })
			);
			return {
				success: `Saved: ${view.name} declares ${view.declared ?? 'no target'} and is ${view.effective ?? 'unplaced'}.`
			};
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
			const registration = core.externalProber.register(principal, {
				name,
				installId,
				intervalSeconds
			});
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
