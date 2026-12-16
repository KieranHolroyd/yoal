/**
 * Scaling (SCALING §2–§3): changing how many copies run without a deploy, and how many the fleet
 * could hold.
 */
import { eq } from 'drizzle-orm';
import { projects, workloadReplicas, workloads } from '@yoal/db';
import { resolvedSpread, workloadSpecSchema, type WorkloadSpec } from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError, ValidationError } from '../errors.ts';
import { planReplicas } from '../replicas.ts';
import { effectiveRuntime } from '../runtime-tier.ts';
import { newId } from '../util.ts';
import type { ProjectRow } from '../projects.ts';
import type { WorkloadRow, ReplicaRow } from './types.ts';
import { reservedMemoryMb, placementSpecFor } from './pure.ts';
import { copyCandidates, copyCandidateSet, scalingMode, effectiveSpread } from './candidates.ts';
import { candidates } from './capacity.ts';
import { writeCopies, copyPlacements, reconcileEndpoints } from './copies.ts';
import { projectSpec, defaultSpec, specOf } from './spec.ts';

/**
 * Change how many copies run, without a deploy. Copies that stay are not touched; new ones are
 * placed on nodes with room and removed ones are the highest indices. Nothing is written when
 * the fleet cannot take the copies, unless `partial` asks for as many as fit (the autoscaler).
 */
export function scaleCopies(
	ctx: CoreContext,
	project: ProjectRow,
	replicas: number,
	options: { partial?: boolean } = {},
): { from: number; to: number; added: Array<{ index: number; nodeId: string }>; removed: Array<{ index: number; nodeId: string }> } {
	if (effectiveRuntime(project) === 'static') throw new ValidationError(`"${project.slug}" is a static site; the edge serves it, so it has no copies to scale.`);
	const workload = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get() ?? null;
	const current = workload ? specOf(ctx, project, workload) : (projectSpec(ctx, project) ?? defaultSpec(ctx, project));
	const from = current.replicas;
	const limit = ctx.cluster.get().replicas.max;
	if (replicas > limit) throw new ValidationError(`This install allows at most ${limit} replicas per workload.`);
	const check = (count: number): WorkloadSpec => {
		const parsed = workloadSpecSchema.safeParse({ ...current, replicas: count });
		if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? 'That number of copies is not valid for this app.', parsed.error.issues);
		return parsed.data;
	};
	let next = check(replicas);
	const { mode, blocker } = scalingMode(ctx, project, next, workload);
	if (replicas > 1 && mode === 'single') throw new ValidationError(`"${project.slug}" cannot run ${replicas} copies: ${blocker}.`);

	if (workload?.rolloutSurge)
		throw new ConflictError(`"${project.slug}" is in the middle of a deploy. Scale it once the new release is up.`);
	const now = ctx.now();
	let added: ReplicaRow[] = [];
	let removed: ReplicaRow[] = [];
	const nodesBefore = new Set(workload ? copyPlacements(ctx, workload).map((copy) => copy.nodeId) : []);
	if (workload) {
		const prior = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
		if (mode === 'spread' || mode === 'stack') {
			const plan = (count: number) =>
				planReplicas({
					regions: featureEnabled(ctx.config, 'REGIONS'),
					count,
					memoryMb: next.memoryMb,
					cpuMillis: Math.round((next.cpus ?? 1) * 1000),
					spread: effectiveSpread(ctx, resolvedSpread(next.placement, placementSpecFor(project), ctx.cluster.get().replicas.spread)),
					strategy: ctx.cluster.get().scheduling.strategy,
					stack: mode === 'stack',
					reason: 'scale',
					existing: copyPlacements(ctx, workload),
					...copyCandidateSet(ctx, project, next, workload.id),
				});
			let planned = plan(replicas);
			if (!planned.ok && options.partial && planned.placeable > from) {
				next = check(planned.placeable);
				planned = plan(planned.placeable);
			}
			if (!planned.ok) throw new ValidationError(planned.message, planned.refusals);
			ctx.quota.assertCanAdmitMemory(project.orgId, project.id, Math.max(0, reservedMemoryMb(next) - workload.memoryMb));
			const assignments = planned.plan.assignments;
			// One copy left on the workload's own node needs no row: it is the plain single-copy shape.
			const collapse = assignments.length === 1 && assignments[0]!.index === 0 && assignments[0]!.nodeId === workload.nodeId;
			if (collapse) {
				removed = prior.filter((row) => row.replicaIndex !== 0);
				ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).run();
			} else {
				// A single copy becoming a set keeps running as copy 0: same id, same unit, no restart.
				const seed =
					prior.length === 0
						? copyPlacements(ctx, workload).map((copy) => ({ id: newId('wrl_'), workloadId: workload.id, projectId: project.id, nodeId: copy.nodeId, replicaIndex: copy.index, status: workload.status, placementReason: 'deploy', deploymentId: null, appliedVersion: null, rolledAt: null, createdAt: now, updatedAt: now }))
						: [];
				for (const row of seed) ctx.db.insert(workloadReplicas).values(row).run();
				const written = writeCopies(ctx, workload.id, project.id, [...prior, ...seed], assignments, now);
				added = written.added;
				removed = written.removed;
				const first = assignments[0]!;
				if (first.nodeId !== workload.nodeId)
					ctx.db.update(workloads).set({ nodeId: first.nodeId }).where(eq(workloads.id, workload.id)).run();
			}
		} else if (replicas > from) {
			// Every copy shares the app's node, so that node must hold the extra reservation.
			const node = candidates(ctx, { excludeWorkloadId: workload.id }).find((candidate) => candidate.id === workload.nodeId);
			const free = node ? node.sliceMemoryMb - node.reservedMemoryMb : 0;
			if (free < reservedMemoryMb(next))
				throw new ValidationError(
					`${node?.name ?? 'Its node'} has ${Math.max(0, free)} MB free, but ${replicas} copies reserve ${reservedMemoryMb(next)} MB${blocker ? `. They cannot use another node because ${blocker}` : ''}.`,
				);
			ctx.quota.assertCanAdmitMemory(project.orgId, project.id, Math.max(0, reservedMemoryMb(next) - workload.memoryMb));
		}
		ctx.db
			.update(workloads)
			.set({ specJson: JSON.stringify(next), memoryMb: reservedMemoryMb(next), updatedAt: now })
			.where(eq(workloads.id, workload.id))
			.run();
	}
	// The configured spec too, so the next deploy plans the same number of copies.
	const configured = projectSpec(ctx, project);
	if (configured) {
		const saved = workloadSpecSchema.safeParse({ ...configured, replicas: next.replicas });
		if (saved.success)
			ctx.db.update(projects).set({ workloadJson: JSON.stringify(saved.data), updatedAt: now }).where(eq(projects.id, project.id)).run();
	}
	if (workload) reconcileEndpoints(ctx, project.id, nodesBefore);
	ctx.projects.bump(project.orgId);
	const brief = (row: ReplicaRow) => ({ index: row.replicaIndex, nodeId: row.nodeId });
	return { from, to: next.replicas, added: added.map(brief), removed: removed.map(brief) };
}

/** How many copies this fleet could run right now, counting the ones that already do. */
export function scaleCapacity(ctx: CoreContext, project: ProjectRow, workload: WorkloadRow | null, spec: WorkloadSpec): number {
	const limit = ctx.cluster.get().replicas.max;
	const { mode } = scalingMode(ctx, project, { ...spec, replicas: 2 }, workload);
	if (mode === 'single') return 1;
	if (mode === 'node') {
		const node = candidates(ctx, { excludeWorkloadId: workload?.id }).find((candidate) => candidate.id === workload?.nodeId);
		if (!node || spec.memoryMb <= 0) return limit;
		return Math.max(1, Math.min(limit, Math.floor((node.sliceMemoryMb - node.reservedMemoryMb) / spec.memoryMb)));
	}
	const planned = planReplicas({
		regions: featureEnabled(ctx.config, 'REGIONS'),
		count: limit,
		memoryMb: spec.memoryMb,
		cpuMillis: Math.round((spec.cpus ?? 1) * 1000),
		spread: effectiveSpread(ctx, resolvedSpread(spec.placement, placementSpecFor(project), ctx.cluster.get().replicas.spread)),
		strategy: ctx.cluster.get().scheduling.strategy,
		stack: mode === 'stack',
		existing: workload ? copyPlacements(ctx, workload) : [],
		candidates: copyCandidates(ctx, project, spec, workload?.id),
	});
	return Math.max(1, planned.ok ? limit : planned.placeable);
}
