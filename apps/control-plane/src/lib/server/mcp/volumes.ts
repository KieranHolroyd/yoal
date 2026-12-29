import * as z from 'zod';
import {
	appVolumeAttachSchema,
	appVolumeDetachSchema,
	appVolumeRestoreSchema,
	appVolumeSnapshotCreateSchema,
} from '@yoal/contracts';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';

/** App volumes (plan 07). */
export function registerVolumeTools({ tool, principal }: McpToolContext): void {
	// --- app volumes (plan 07; ids and mount paths only, never a host path) -----------------
	tool(
		'list_volumes',
		{
			title: 'List app volumes',
			description:
				'List the persistent app volumes for one project, with size, usage, status, attachments and the current read-write owner. No host path or device is returned.',
			inputSchema: z.object({ project: z.string().describe('Project slug') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { project, volumes: core.appVolumes.list(principal, row) };
			}),
	);

	tool(
		'create_volume',
		{
			title: 'Create app volume',
			description:
				"Create a project-owned persistent volume with a size quota. `storage` picks where it lives: `system` (the node's system disk), `fast` or `bulk` disks, or one disk by name; omitted uses the app-volumes default from System → Disks & shares. Disk admission reserves at most 90% of free space. Attach it with attach_volume.",
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				name: z.string().min(3).max(40).describe('Volume name (slug rules)'),
				sizeMb: z.number().int().min(1).max(1_048_576).default(1024).describe('Quota in MB'),
				storage: z.string().min(3).max(40).optional().describe('system, fast, bulk or a disk name'),
				singleWriter: z.boolean().default(true),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				const view = core.appVolumes.create(principal, row, input);
				return {
					volume: view,
					nextSteps: [
						`Attach it with attach_volume({ project: "${project}", volume: "${view.name}", mountPath: "/var/lib/app" }).`,
						'Mount paths are inside the workload; they are never host paths.',
					],
				};
			}),
	);

	tool(
		'attach_volume',
		{
			title: 'Attach app volume',
			description:
				'Mount a volume into a project workload at an absolute sandbox path. A single-writer volume refuses a second read-write attachment; read-only attachments are unlimited. The app restarts with the mount.',
			inputSchema: appVolumeAttachSchema.extend({
				project: z.string().describe('Project slug'),
				volume: z.string().describe('Volume name'),
				workload: z.string().optional().describe('Workload id or project slug; defaults to the project'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, volume, workload, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				const view = core.appVolumes.attach(principal, row, volume, {
					...input,
					workload: workload ?? project,
				});
				return {
					volume: view,
					nextSteps: [
						'The workload restarts with the mount on its node; a missing backing mount fails the start.',
					],
				};
			}),
	);

	tool(
		'detach_volume',
		{
			title: 'Detach app volume',
			description:
				'Unmount a volume from a project workload. The volume and its data are untouched and can be attached again.',
			inputSchema: appVolumeDetachSchema.extend({
				project: z.string().describe('Project slug'),
				volume: z.string().describe('Volume name'),
				workload: z.string().optional().describe('Workload id or project slug; defaults to the project'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, volume, workload, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				core.appVolumes.detach(principal, row, volume, {
					...input,
					workload: workload ?? project,
				});
				return { ok: true, project, volume };
			}),
	);

	tool(
		'list_volume_snapshots',
		{
			title: 'List app volume snapshots',
			description:
				'List the snapshots of one app volume, newest first: status, size, sha256 checksum, how the node copied it (`reflink`, `paused`, `idle` or `live`), the backup target it was written to and when a restore last verified it. ' +
				'A trashed volume keeps its snapshots until it is purged.',
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				volume: z.string().describe('Volume name'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('project:read'),
		},
		async ({ project, volume }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { project, volume, snapshots: core.appVolumes.lifecycle.listSnapshots(principal, row, volume) };
			}),
	);

	tool(
		'snapshot_volume',
		{
			title: 'Snapshot app volume',
			description:
				"Queue a snapshot of an app volume. Its node pauses the read-write writer (a cgroup freeze, not a restart) while it copies, then streams a gzip tar to the backup target that applies now (or `target`). " +
				'`quiesce: false` copies without pausing and may be inconsistent. Agents should call this before a risky migration; follow it with list_volume_snapshots.',
			inputSchema: appVolumeSnapshotCreateSchema.extend({
				project: z.string().describe('Project slug'),
				volume: z.string().describe('Volume name'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, volume, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				const snapshot = core.appVolumes.lifecycle.createSnapshot(principal, row, volume, input);
				return {
					snapshot,
					nextSteps: [
						...(snapshot.quiesce ? [] : ['quiesce is off: the copy may be inconsistent if the app writes while it runs.']),
						'The volume\'s node picks the task up on its next pull; poll list_volume_snapshots until status is ok or failed.',
					],
				};
			}),
	);

	tool(
		'restore_volume',
		{
			title: 'Restore app volume snapshot',
			description:
				'Restore a completed snapshot into a NEW volume in the same project (never over the source), on the same disk and at least the same size. ' +
				'Quotas and disk admission apply. The new volume cannot be attached until its node has extracted the archive and matched its checksum.',
			inputSchema: appVolumeRestoreSchema.extend({
				project: z.string().describe('Project slug'),
				volume: z.string().describe('Source volume name'),
				snapshotId: z.string().describe('Snapshot id (avs_…) from list_volume_snapshots'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
		},
		async ({ project, volume, snapshotId, ...input }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				const view = core.appVolumes.lifecycle.restore(principal, row, volume, snapshotId, input);
				return {
					volume: view,
					nextSteps: [
						`Poll list_volumes until "${view.name}" is ready (restoringFrom is null).`,
						`Then attach it with attach_volume({ project: "${project}", volume: "${view.name}", mountPath: "/var/lib/app" }).`,
					],
				};
			}),
	);
}
