import { fail } from '@sveltejs/kit';
import type { NodeView } from '@yoal/core';
import type { DiskView, NodeCapacityView, NodeDrainReport, NodeRole, NodeRolloutView } from '@yoal/contracts';
import { canViewPlatform, parseTaintList } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { createJoinCommand, parseRoles } from './_join.server.js';
import { navHints } from '../settings/_lib/hints.server.js';
import { rolloutActions } from './_rollout.server.js';
import {
	failStatus,
	formBoolean,
	formOptionalPositiveInt,
	formString,
	toFormFailure
} from '../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal!;
	let nodes: NodeView[] = [];
	let denied = false;
	let capacity: NodeCapacityView[] = [];
	try {
		nodes = core.nodes.list(principal);
		capacity = core.workloads.capacity(principal);
	} catch {
		denied = true;
	}

	// Disks per node, read-only here; adding and editing them is Platform → Disks (D169).
	const disksByNode: Record<string, DiskView[]> = {};
	if (!denied) {
		try {
			for (const node of core.disks.overview(principal).nodes) disksByNode[node.id] = node.disks;
		} catch {
			// Platform viewers without storage read keep the rest of the page.
		}
	}

	// Fleet node updates (CLUSTERING §3.11, D217): the running or paused rollout, the last few, and
	// the defaults the Update fleet dialog starts from.
	let activeRollout: NodeRolloutView | null = null;
	let recentRollouts: NodeRolloutView[] = [];
	if (!denied) {
		try {
			activeRollout = core.nodeRollouts.active(principal);
			recentRollouts = core.nodeRollouts.list(principal, 6);
		} catch {
			// Viewers without platform:read keep the rest of the page.
		}
	}

	// What each draining node still holds and what the drain is doing about it (D271).
	const drainReports: Record<string, NodeDrainReport> = {};
	if (!denied) {
		for (const node of nodes) {
			if (node.status !== 'draining') continue;
			try {
				drainReports[node.id] = core.nodes.drainReport(principal, node.id);
			} catch {
				// The rest of the page still loads.
			}
		}
	}

	const cluster = core.cluster.get();

	return {
		/** Counts and status dots for the Platform pane, which this page opens (D317). */
		hints: navHints(principal),
		nodes,
		capacity,
		drainReports,
		denied,
		disksByNode,
		platformOrigin: core.ctx.config.platformOrigin,
		/** The release nodes should run: the control plane's own version (D99). */
		targetVersion: core.ctx.config.desiredAgentVersion ?? null,
		activeRollout,
		recentRollouts,
		rolloutDefaults: cluster.updates,
		/** Starting, resuming and cancelling need `platform:updates` from a dashboard session. */
		canUpdateFleet: !denied && core.ctx.platformIam.allows(principal, 'platform:updates'),
		/** A node's own services' logs are `platform` scopes: platform admins only (docs/LOGS.md §10.5). */
		canReadPlatformLogs: !denied && canViewPlatform(principal) && principal.permissions.has('logs:read'),
		/** The node region field shows only while YOAL_FEATURE_REGIONS is on (HA-PLAN H26). */
		regionsEnabled: core.regions.enabled(),
		/** For the high availability summary: `single` is off. */
		haProfile: cluster.ha.profile
	};
};

export const actions: Actions = {
	createToken: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		try {
			// The roles a join with this token may take (HA Wave 5); none ticked allows none.
			const join = createJoinCommand(principal, {
				networkMode: formString(data, 'networkMode') === 'external' ? 'external' : 'yoal',
				roles: parseRoles(data.getAll('roles')),
				zone: formString(data, 'zone'),
				name: formString(data, 'name'),
				address: formString(data, 'address'),
				labels: formString(data, 'labels'),
				taints: formString(data, 'taints')
			});
			return {
				success: 'Join token created. It is single-use and expires in one hour.',
				token: join.token,
				command: join.command,
				expiresAt: join.expiresAt
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	setDraining: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		const draining = formBoolean(data, 'draining');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });

		try {
			core.nodes.setDraining(principal, nodeId, draining);
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}

		return {
			success: draining
				? 'Node is draining: no new placements, and apps and database replicas move off it.'
				: 'Node resumed and available for placements.'
		};
	},

	updateNode: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });
		const name = formString(data, 'name');
		if (!name) return fail(400, { message: 'Give the node a name.' });
		const sliceMemoryMb = formOptionalPositiveInt(data, 'sliceMemoryMb');
		const sliceCpuWeight = formOptionalPositiveInt(data, 'sliceCpuWeight');
		if (sliceMemoryMb === null)
			return fail(400, { message: 'Slice memory must be a whole number of MB.' });
		if (sliceCpuWeight === null)
			return fail(400, { message: 'CPU weight must be a whole number.' });
		const roles = data.getAll('roles').map(String).filter(Boolean) as NodeRole[];
		if (roles.length === 0) return fail(400, { message: 'A node needs at least one role.' });
		const cpuBudgetRaw = formString(data, 'cpuBudgetMillis');
		const cpuBudgetMillis = cpuBudgetRaw ? Number(cpuBudgetRaw) : null;
		if (cpuBudgetRaw && (!Number.isInteger(cpuBudgetMillis) || (cpuBudgetMillis ?? 0) <= 0))
			return fail(400, { message: 'CPU budget must be a positive whole number of millis.' });
		const labels: Record<string, string> = {};
		for (const line of formString(data, 'labels').split(/\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const at = trimmed.indexOf('=');
			if (at <= 0) return fail(400, { message: `Label "${trimmed}" needs the form key=value.` });
			labels[trimmed.slice(0, at).trim()] = trimmed.slice(at + 1).trim();
		}
		// Taints (D454): one per line or comma, `key=value:NoSchedule`. Only sent when the field is.
		const taints = data.has('taints') ? parseTaintList(formString(data, 'taints')) : undefined;
		if (taints === null)
			return fail(400, {
				message: 'Taints are key=value:NoSchedule (or :PreferNoSchedule), one per line.'
			});

		try {
			core.nodes.update(principal, nodeId, {
				name,
				publicAddress: formString(data, 'publicAddress') || null,
				sliceMemoryMb,
				sliceCpuWeight,
				canBuild: formBoolean(data, 'canBuild'),
				zone: formString(data, 'zone') || 'default',
				// Only sent when the field is shown (REGIONS on); blank is the default region.
				...(data.has('region') ? { region: formString(data, 'region') || 'default' } : {}),
				roles,
				labels,
				...(taints ? { taints } : {}),
				lanEndpoint: formString(data, 'lanEndpoint') || null,
				privateNetwork: formString(data, 'privateNetwork') || null,
				cpuBudgetMillis,
				// Blank restores the install default.
				dataDir: formString(data, 'dataDir') || null,
				buildDir: formString(data, 'buildDir') || null
			});
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}

		return { success: 'Node updated. The agent applies the change on its next pull.' };
	},

	/** Maintenance mode (D452): no new placements, alerts quiet, rollouts skip it; nothing moves. */
	setMaintenance: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });
		const on = formBoolean(data, 'maintenance');
		try {
			if (!on) {
				const node = core.nodes.clearMaintenance(principal, nodeId);
				return { success: `${node.name} is out of maintenance and takes new placements again.` };
			}
			const reason = formString(data, 'reason');
			if (!reason) return fail(400, { message: 'Say why the node is in maintenance.' });
			// `datetime-local` posts local wall time with no zone; the page sends the offset it used.
			const untilLocal = formString(data, 'until');
			const offset = Number(formString(data, 'tzOffset') || '0');
			let until: string | undefined;
			if (untilLocal) {
				const parsed = Date.parse(`${untilLocal}:00Z`);
				if (!Number.isFinite(parsed)) return fail(400, { message: 'The end time is not a date.' });
				until = new Date(parsed + (Number.isFinite(offset) ? offset : 0) * 60_000).toISOString();
			}
			const node = core.nodes.setMaintenance(principal, nodeId, { reason, ...(until ? { until } : {}) });
			return {
				success: `${node.name} is in maintenance: no new placements and its alerts are quiet. Nothing on it moves.`
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	setBuilder: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		const builder = formBoolean(data, 'builder');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });

		try {
			core.nodes.setBuilder(principal, nodeId, builder);
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}

		return {
			success: builder
				? 'Node is now a Builder. It claims git builds one at a time.'
				: 'Builder role removed. Queued builds will wait for another Builder.'
		};
	},

	setEdge: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });
		try {
			const node = core.nodes.setEdge(principal, nodeId);
			return {
				success: `${node.name} is now the edge node. Static sites move to it on the next pull; point DNS at it if it is a different machine.`
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	removeNode: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });

		try {
			const { requeuedBuilds } = core.nodes.remove(principal, nodeId);
			const builds =
				requeuedBuilds > 0
					? ` ${requeuedBuilds} build${requeuedBuilds === 1 ? '' : 's'} it had claimed went back to the queue.`
					: '';
			return {
				success: `Node removed and its token revoked.${builds} Uninstall the agent on the machine to stop it.`
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	updateAgent: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });

		try {
			const node = core.nodes.requestUpdate(principal, nodeId);
			return {
				success: `${node.name} will install ${node.update?.version ?? 'the new release'} on its next check. Its agent restarts when it is done.`
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	// Fleet updates in waves (CLUSTERING §3.11); shared with Platform → Updates.
	...rolloutActions,

	rotateToken: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const nodeId = formString(data, 'nodeId');
		if (!nodeId) return fail(400, { message: 'Missing node id.' });

		try {
			const rotated = core.nodes.rotateToken(principal, nodeId);
			return {
				success:
					'Node token rotated. Update /etc/yoal/agent.env on the node and restart the agent.',
				rotatedToken: rotated.token,
				nodeId
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	}
};
