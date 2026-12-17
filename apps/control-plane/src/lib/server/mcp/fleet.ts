import * as z from 'zod';
import { haCertificateSources, haInitSteeringDrivers, haProfiles } from '@yoal/contracts';
import { CoreError } from '@yoal/core';
import { core } from '../core';
import { HA_MODE_OFF_MESSAGE } from '../ha-mode';
import { requires, run, type McpToolContext } from './registry';
import { type HaInitSteering } from './helpers';

/** HA tools answer `ha_mode_off` while HA mode is off (D519), like the REST endpoints they mirror. */
function requireHaMode(): void {
	if (!core.ctx.cluster.haModeEnabled()) throw new CoreError('ha_mode_off', HA_MODE_OFF_MESSAGE, 409);
}

/** Nodes, fleet, HA and the organisation list: platform reads only (docs/CLUSTERING.md §12.4). */
export function registerFleetTools({ tool, principal }: McpToolContext): void {
	tool(
		'list_nodes',
		{
			title: 'List nodes',
			description: 'List fleet nodes (read-only). Requires a platform admin role.',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => ({ nodes: core.nodes.list(principal) })),
	);

	tool(
		'get_ha_status',
		{
			title: 'Get HA status',
			description:
				'Read the failover controller (read-only): whether automatic failover is on, the controller lease (epoch, holder), ' +
				'nodes and how long each has been silent, the ingress record set, databases whose primary is lost with the replica a ' +
				'promotion would pick, recent failover events (replica moves, ingress withdrawals, database decisions), and each ' +
				'project’s declared HA target against its effective level (HA-PLAN W15), and, while regions are on, each region ' +
				'with its zones and nodes plus the open and recent region promotions. ' +
				'Requires a platform admin role. MCP never changes placement or promotes anything, a region included (CLUSTERING §12.4).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () =>
			run(() => {
				requireHaMode();
				return {
					...core.failover.status(principal),
					planes: core.cluster.get().ha.planes,
					haTargets: core.slos.targets(principal),
					...(core.regions.enabled() ? { regions: core.regions.view(principal) } : {}),
				};
			}),
	);

	tool(
		'get_ha_init_plan',
		{
			title: 'Get HA init plan',
			description:
				'Read what `yoal ha init` would do across the three HA planes (workloads, agent, controlPlane) or a legacy profile (read-only): ' +
				'the YOAL_FEATURE_* lines to put in yoal.env on every control-plane host, the cluster settings it sets and their current values, ' +
				'the questions (steering, certificate source, standby region) with defaults, the preflight, and every reason applying it would be refused now. ' +
				'Requires a platform operator or admin role. MCP never applies a profile; a platform admin applies it from the dashboard or CLI.',
			inputSchema: z.object({
				profile: z.enum(haProfiles).optional().describe('Legacy profile shorthand (default ha when no plane mode is given)'),
				workloads: z.enum(['single', 'ha', 'ha-dr']).optional().describe('Workloads plane mode (apps, ingress, databases)'),
				agent: z.enum(['standard', 'ha']).optional().describe('Agent plane mode (node runtime & autonomous failover)'),
				controlPlane: z.enum(['single', 'ha']).optional().describe('Control plane mode (single or warm standby)'),
				steering: z.enum(haInitSteeringDrivers as [HaInitSteering, ...HaInitSteering[]]).optional().describe('Steering driver answer'),
				certificates: z.enum(haCertificateSources).optional().describe('Certificate source answer'),
				standbyRegion: z.string().max(64).optional().describe('ha-dr only: the standby region'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ profile, workloads, agent, controlPlane, steering, certificates, standbyRegion }) =>
			run(() => {
				requireHaMode();
				const planes = {
					...(workloads ? { workloads } : {}),
					...(agent ? { agent } : {}),
					...(controlPlane ? { controlPlane } : {}),
				};
				return core.haInit.plan(principal, {
					...(Object.keys(planes).length > 0 ? { planes } : { profile: profile ?? 'ha' }),
					answers: {
						...(steering ? { steering } : {}),
						...(certificates ? { certificates } : {}),
						...(standbyRegion ? { standbyRegion } : {}),
					},
				});
			}),
	);

	tool(
		'get_ha_checks',
		{
			title: 'Get HA checks',
			description:
				'Run the HA preflight (`yoal ha preflight`) or the doctor (`yoal doctor`), read-only: every check tagged with its owning plane ' +
				'(workloads, agent, controlPlane), pass/warn/fail/skip, what was observed, and the exact fix. The preflight checks a plane ' +
				'combination or profile before `ha init`; the doctor checks the running install and each node. ' +
				'Requires a platform operator or admin role.',
			inputSchema: z.object({
				mode: z.enum(['preflight', 'doctor']).default('preflight'),
				profile: z.enum(haProfiles).optional().describe('Preflight only; default the install’s own planes'),
				workloads: z.enum(['single', 'ha', 'ha-dr']).optional().describe('Preflight only: target workloads plane mode'),
				agent: z.enum(['standard', 'ha']).optional().describe('Preflight only: target agent plane mode'),
				controlPlane: z.enum(['single', 'ha']).optional().describe('Preflight only: target control plane mode'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ mode, profile, workloads, agent, controlPlane }) =>
			run(() => {
				requireHaMode();
				if (mode === 'doctor') return core.haDoctor.doctor(principal);
				const current = core.cluster.get().ha.planes;
				const hasPlanes = workloads !== undefined || agent !== undefined || controlPlane !== undefined;
				const planes = hasPlanes
					? {
							workloads: workloads ?? current.workloads,
							agent: agent ?? current.agent,
							controlPlane: controlPlane ?? current.controlPlane,
						}
					: undefined;
				return core.haDoctor.preflight(principal, profile, planes ? { planes } : {});
			}),
	);

	tool(
		'list_ha_drills',
		{
			title: 'List HA drills',
			description:
				'Read the drill catalogue and recent results (read-only): every scenario (`yoal ha drill <scenario>`), whether it runs on a fleet ' +
				'or only in the lab and why, its confirmation, flags, minimum HA level and bound; then recent runs, newest first, with the measured ' +
				'RTO, lost commits, failed requests or refusal. Requires a platform operator or admin role. MCP never starts a drill.',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(200).default(20).describe('Recent runs to list'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ limit }) =>
			run(() => {
				requireHaMode();
				return { scenarios: core.haDrills.catalogue(principal).scenarios, runs: core.haDrills.list(principal, limit) };
			}),
	);

	tool(
		'get_attachment_endpoints',
		{
			title: 'Get attachment endpoints',
			description:
				'Read how every app reaches each database attached to it (read-only): per node holding a copy, the mode ' +
				'(`gateway`: its stable endpoint; `endpoint`: a loopback endpoint to another node; `direct`: on the database’s node; `none`: no URL), ' +
				'the host and port the app connects to, its pooled and read ports, and the node the connection lands on. ' +
				'Ports and nodes only, never a credential. Use it when an app cannot reach its database. ' +
				'Requires a platform operator or admin role. Moving apps to their endpoints needs `yoal ha migrate attachments --apply` (platform admin).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => core.endpoints.attachmentsView(principal)),
	);

	tool(
		'get_fleet',
		{
			title: 'Get fleet',
			description:
				'Read how the fleet\'s capacity is used (read-only): per node the admission ceiling, memory reserved and in use, CPU, how many copies it holds and how many may move; ' +
				'every copy with the reason it is pinned to its node, if any; and the moves a rebalance would make with the gap before and after. ' +
				'Requires a platform admin role. MCP never moves a workload (CLUSTERING §12.4).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => core.scheduling.view(principal)),
	);

	tool(
		'get_node_links',
		{
			title: 'Get node links',
			description:
				'Read the links between nodes (read-only): for every pair, the path traffic takes (a private network, a public endpoint, or relayed through a hub), ' +
				'the latest round trip and loss, the last hour of round trips, since when a link has been down, and the last throughput test in each direction. ' +
				'Requires a platform admin role. Starting a link test needs the dashboard or CLI.',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => core.links.view(principal)),
	);
	tool(
		'get_node_capacity',
		{
			title: 'Get node capacity',
			description: 'Per-node workload-slice budget and reservation (platform admin view).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => ({ capacity: core.workloads.capacity(principal) })),
	);

	tool(
		'list_organizations',
		{
			title: 'List organisations',
			description:
				'List every organisation on this install (read-only): status (active, suspended, deleting or purged), owners, a pending owner ' +
				'invitation, member, project, database and storage counts, the suspension reason, when a deleting one is purged and what ' +
				'its purge is waiting for. Requires a platform admin role. Creating, suspending, deleting and purging organisations are ' +
				'dashboard-only (docs/ORGANISATIONS.md).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async () => run(() => ({ organizations: core.orgs.platformList(principal) })),
	);

}
