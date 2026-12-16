import * as z from 'zod';
import { workloadSpecSchema, RELEASE_PHASE_SPEC_FIELDS, type WorkloadSpecInput } from '@yoal/contracts';
import { featureEnabled } from '@yoal/core';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';

/** Workloads: spec, copies and autoscaling. */
export function registerWorkloadTools({ tool, principal }: McpToolContext): void {
	// --- workloads ----------------------------------------------------------
	tool(
		'get_workload',
		{
			title: 'Get workload',
			description:
				'Get the current tier 2/3 runtime spec and status for a project. Read it before set_workload, which replaces the whole spec. Secret values are never returned, only references.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:read'),
		},
		async ({ project }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { workload: core.workloads.get(principal, row), spec: core.workloads.projectSpec(row) };
			}),
	);

	tool(
		'set_workload',
		{
			title: 'Set workload',
			description:
				'REPLACES the whole runtime spec of a process/container project: every field you leave out goes back to its default, including the `env` map and the `secrets` list, so a call without them removes every variable and secret reference. ' +
				'Read the current spec with get_workload, change what you need and send all of it back. The running app restarts with the new spec. ' +
				'Secrets are references only; values never leave the platform (store a value with set_secret). A reference resolves to the project\'s own secret, then the organisation\'s; unknown names, missing pinned versions and names set both as plain env and by a secret are refused. ' +
				'To change only the number of copies use scale_project; for the autoscaling policy use set_autoscaling.',
			// HA-PLAN H25: the release-phase fields are advertised only while RELEASE_PHASE is on.
			// While it is off the schema passes unknown keys through, so `setSpec` refuses one with
			// the flag's message instead of the tool dropping it without a word.
			inputSchema: featureEnabled(core.ctx.config, 'RELEASE_PHASE')
				? workloadSpecSchema.extend({ project: z.string() })
				: z.looseObject({
						...Object.fromEntries(
							Object.entries(workloadSpecSchema.shape).filter(
								([key]) => !(RELEASE_PHASE_SPEC_FIELDS as readonly string[]).includes(key)
							)
						),
						project: z.string()
					}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }: { project: string } & Record<string, unknown>) =>
			run(() =>
				core.workloads.setSpec(principal, core.projects.requireRow(principal, project), input as WorkloadSpecInput)
			),
	);

	tool(
		'get_scaling',
		{
			title: 'Get scaling',
			description:
				'Read how an app is scaled (read-only): how many copies run and on which nodes, each copy\'s status, release, memory and CPU, ' +
				'how many copies this fleet has room for and what stops the app scaling across nodes if anything does, a rollout in progress or paused, ' +
				'the autoscaling policy with its last measurement and decision, and recent scaling events (docs/SCALING.md).',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) => run(() => core.scaling.view(principal, core.projects.requireRow(principal, project))),
	);

	tool(
		'scale_project',
		{
			title: 'Scale project',
			description:
				'Set how many copies of an app run. Takes effect at once with no deploy, and running copies are not restarted. ' +
				'An HTTP app runs one copy per node, so the count cannot exceed the nodes with room; a worker spreads across nodes and then shares them. ' +
				'Refused, with the reason, when the app must stay on one node (a data directory, an app volume, a pinned placement) or the fleet has no room. ' +
				'While autoscaling is on the count must stay inside its bounds.',
			inputSchema: z.object({ project: z.string(), replicas: z.number().int().min(1).max(20) }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, replicas }) => run(() => core.scaling.scale(principal, core.projects.requireRow(principal, project), { replicas })),
	);

	tool(
		'set_autoscaling',
		{
			title: 'Set autoscaling',
			description:
				'Turn autoscaling on or off for an app and set its policy: the bounds on the number of copies (min, max), the signal (cpu or memory as a percentage of each copy\'s limit, ' +
				'or requests per second per copy, which needs telemetry), its target, and how many minutes the load must stay low before a copy is removed. ' +
				'Scaling up is immediate; scaling down removes one copy at a time. Turning it on brings the app inside its bounds straight away. ' +
				'Merges: fields you leave out keep their current values.',
			inputSchema: z.object({
				project: z.string(),
				enabled: z.boolean(),
				min: z.number().int().min(1).max(20).optional(),
				max: z.number().int().min(1).max(20).optional(),
				metric: z.enum(['cpu', 'memory', 'requests']).optional(),
				target: z.number().positive().optional(),
				scaleDownMinutes: z.number().int().min(1).max(120).optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				// Unset fields keep what the policy already has.
				const current = core.scaling.policy(principal, row);
				const defined = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
				return core.scaling.setPolicy(principal, row, { ...current, ...defined });
			}),
	);
}
