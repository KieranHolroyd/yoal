/**
 * Rolling deploys (SCALING §4, HA-PLAN H25): advancing each rollout one copy at a time,
 * release-command gates, canaries judged on the edge's own counters, and ending a surge.
 */
import { eq } from 'drizzle-orm';
import { deploymentCanaries, nodes, projects, workloadReplicas, workloads } from '@yoal/db';
import type { CanarySample, UpstreamCounter, Principal, WorkloadSpec } from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import { judgeCanary } from '../canary-judge.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError } from '../errors.ts';
import { parseJson } from '../util.ts';
import type { ProjectRow } from '../projects.ts';
import type { WorkloadRow, ReplicaRow } from './types.ts';
import { reservedMemoryMb } from './pure.ts';
import { copyRelease, reconcileEndpoints } from './copies.ts';
import { specOf, requireProject } from './spec.ts';

/** One edge counter window as a heartbeat delivered it, with the node that reported it. */
export type UpstreamCounterWindow = UpstreamCounter & { nodeId: string };

/**
 * How long the edge's per-upstream counter windows are kept in memory for a canary judge. A soak is
 * at most an hour (`rolloutSpecSchema`), and the judge only reads a window that begins at the
 * canary's settle time; the control plane losing a window makes it wait for the next heartbeat.
 */
const UPSTREAM_COUNTER_RETENTION_MS = 2 * 60 * 60 * 1000;
/** Most windows kept across all projects, so a large fleet cannot grow this without bound. */
const UPSTREAM_COUNTER_LIMIT = 20_000;

/**
 * Keep the edge's counter windows for the canary judge (HA-PLAN H25 "Canary"). Only kept while
 * the release phase is on; sorted by `to` so old windows leave cheaply.
 */
export function recordUpstreamCounters(ctx: CoreContext, store: UpstreamCounterWindow[], nodeId: string, counters: readonly UpstreamCounter[]): void {
	if (!featureEnabled(ctx.config, 'RELEASE_PHASE')) return;
	for (const counter of counters) store.push({ ...counter, nodeId });
	const horizon = ctx.now() - UPSTREAM_COUNTER_RETENTION_MS;
	let drop = 0;
	while (drop < store.length && store[drop]!.to < horizon) drop++;
	if (drop > 0) store.splice(0, drop);
	const excess = store.length - UPSTREAM_COUNTER_LIMIT;
	if (excess > 0) store.splice(0, excess);
}

/**
 * Pause, or roll back, a rollout that never touched a copy (a failed release command) or whose
 * canary failed. The previous release is known to work, so it comes back by itself once, as a
 * failed copy does; otherwise every copy stays where it is and a person decides.
 */
export function failRolloutBeforeOrDuring(
	ctx: CoreContext,
	workload: WorkloadRow,
	project: ProjectRow | null | undefined,
	rows: ReplicaRow[],
	waiting: ReplicaRow[],
	slug: string,
	what: string,
	now: number,
	alerts: Array<{ key: string; title: string; detail: string; severity: 'warning' | 'info' }>,
	someCopiesMoved = true,
): void {
	const from = workload.rolloutFromDeploymentId;
	if (project && from && !workload.rolloutAuto && ctx.cluster.get().scheduling.autoRollback && copyRelease(ctx, from)) {
		const serving = waiting.length > 0 ? 'The app kept serving on the previous release throughout.' : '';
		const detail = `${what} ${slug} was rolled back to its previous release automatically. ${serving}`.trim();
		// Nothing rolled (a failed release command): the copies are already the previous release,
		// so only the pointers move. Otherwise the copies that did roll are brought back by tick.
		if (someCopiesMoved) ctx.deployments.revertFailedRelease(project, workload.deploymentId, from, what);
		else ctx.deployments.abandonFailedRelease(project, workload.deploymentId, from, what);
		ctx.db.update(workloads).set({ rollbackNote: detail, rollbackAt: now }).where(eq(workloads.id, workload.id)).run();
		alerts.push({ key: `rollout:${workload.id}`, title: `${slug}: a failed release was rolled back`, detail, severity: 'warning' });
		return;
	}
	const rest =
		waiting.length > 0
			? `The rollout is paused: ${waiting.length} of ${rows.length} ${waiting.length === 1 ? 'copy still runs' : 'copies still run'} the previous release and ${waiting.length === 1 ? 'keeps' : 'keep'} serving.`
			: 'Every other copy is on the new release.';
	const detail = `${what} ${rest} Roll back, or deploy a fix.`;
	ctx.db.update(workloads).set({ rolloutStatus: 'paused', rolloutMessage: detail, updatedAt: now }).where(eq(workloads.id, workload.id)).run();
	alerts.push({ key: `rollout:${workload.id}`, title: `Rollout of ${slug} paused`, detail, severity: 'warning' });
}

/** A deployment's canary state, created when its rollout first reaches the canary step. */
export function ensureCanary(
	ctx: CoreContext,
	workload: WorkloadRow,
	spec: WorkloadSpec,
	waiting: ReplicaRow[],
	rows: ReplicaRow[],
	now: number,
): typeof deploymentCanaries.$inferSelect | null {
	const count = spec.rollout?.canary ?? 0;
	if (count <= 0) return null;
	const existing = ctx.db
		.select()
		.from(deploymentCanaries)
		.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
		.get();
	if (existing) return existing;
	const copies = [...(waiting.length > 0 ? waiting : rows)].sort((a, b) => a.replicaIndex - b.replicaIndex).slice(0, count);
	if (copies.length === 0) return null;
	ctx.db
		.insert(deploymentCanaries)
		.values({
			deploymentId: workload.deploymentId,
			workloadId: workload.id,
			state: 'soaking',
			canaryCopies: copies.length,
			soakSeconds: spec.rollout!.soakSeconds,
			copiesJson: JSON.stringify(copies.map((copy) => copy.id)),
			startedAt: now,
			updatedAt: now,
		})
		.run();
	return ctx.db
		.select()
		.from(deploymentCanaries)
		.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
		.get()!;
}

/**
 * The edge's own counters for the canary copies and the copies still on the previous release,
 * over the soak window (H25, H28). A window belongs to a copy's node: a remote copy is dialled
 * as `http://<node address>`, a local one as a socket or loopback address the reporting node
 * itself serves. p95 across windows is request-weighted: an approximation, chosen so a short
 * quiet window cannot move it and it never needs ClickHouse.
 */
export function canarySample(
	ctx: CoreContext,
	counters: readonly UpstreamCounterWindow[],
	project: ProjectRow,
	rows: ReplicaRow[],
	canaryIds: string[],
	from: number,
	now: number,
): { canary: CanarySample; baseline: CanarySample } {
	const canary = new Set(canaryIds);
	const canaryNodes = new Set(rows.filter((row) => canary.has(row.id)).map((row) => row.nodeId));
	const addressOf = new Map(
		ctx.db
			.select({ id: nodes.id, address: nodes.publicAddress })
			.from(nodes)
			.all()
			.flatMap((node) => (node.address ? [[node.address, node.id] as const] : [])),
	);
	const nodeOf = (counter: UpstreamCounter & { nodeId: string }): string => {
		const remote = /^http:\/\/(.+)$/.exec(counter.upstream);
		return (remote ? addressOf.get(remote[1]!) : counter.nodeId) ?? counter.nodeId;
	};
	const windows = counters.filter(
		(counter) => counter.projectId === project.id && counter.to > from && counter.from < now,
	);
	const aggregate = (selected: typeof windows): CanarySample => {
		let requests = 0;
		let status5xx = 0;
		let weighted = 0;
		for (const window of selected) {
			requests += window.requests;
			status5xx += window.status5xx;
			weighted += window.durationP95Ms * window.requests;
		}
		return { requests, status5xx, durationP95Ms: requests > 0 ? weighted / requests : 0 };
	};
	return {
		canary: aggregate(windows.filter((counter) => canaryNodes.has(nodeOf(counter)))),
		baseline: aggregate(windows.filter((counter) => !canaryNodes.has(nodeOf(counter)))),
	};
}

/**
 * Advance every rollout by at most one copy. A copy is restarted on the new release only when
 * every copy already on it is confirmed running, so a set never loses more than one copy at a
 * time. A copy that fails, or does not come up in time, pauses the rollout: the copies not yet
 * reached keep serving the previous release, and nothing more is touched until a human acts.
 * A release command gates the first copy (H25, I16); with `rollout.canary` the first copies
 * soak and are judged on the edge's own counters before the rest follow.
 * Called by the controller that holds the failover lease.
 */
export function rolloutTick(ctx: CoreContext, counters: readonly UpstreamCounterWindow[], now: number = ctx.now()): Array<{ key: string; title: string; detail: string; severity: 'warning' | 'info' }> {
	const alerts: Array<{ key: string; title: string; detail: string; severity: 'warning' | 'info' }> = [];
	const timeoutMs = ctx.cluster.get().scheduling.rolloutTimeoutSeconds * 1000;
	const rolling = ctx.db.select().from(workloads).where(eq(workloads.rolloutStatus, 'rolling')).all();
	for (const workload of rolling) {
		const rows = ctx.db
			.select()
			.from(workloadReplicas)
			.where(eq(workloadReplicas.workloadId, workload.id))
			.all()
			.sort((a, b) => a.replicaIndex - b.replicaIndex);
		const project = ctx.db.select().from(projects).where(eq(projects.id, workload.projectId)).get();
		// Copies that are not serving anyway go first, so a rollout never takes a healthy copy
		// down while a broken one is still waiting for the fix.
		const waiting = rows
			.filter((row) => row.deploymentId !== null && row.deploymentId !== workload.deploymentId)
			.sort((a, b) => Number(a.status === 'running') - Number(b.status === 'running') || a.replicaIndex - b.replicaIndex);
		const updated = rows.filter((row) => !waiting.includes(row));
		const slug = project?.slug ?? workload.projectId;
		const spec = project ? specOf(ctx, project, workload) : null;
		// The release command gates the whole rollout (H25, I16): a failed or expired run fails
		// the deployment before any copy moves; a live one keeps waiting, never starts a copy.
		const gate = spec?.release && featureEnabled(ctx.config, 'RELEASE_PHASE') ? ctx.releaseCommands.gate(workload.deploymentId) : null;
		if (gate && gate.state !== 'succeeded') {
			if (gate.state === 'failed') {
				const what =
					gate.run.status === 'timeout'
						? `The release command for ${slug} timed out with an unknown outcome, so it is not run again automatically.`
						: `The release command for ${slug} failed${gate.run.exitCode !== null ? ` (exit ${gate.run.exitCode})` : ''}${gate.run.error ? `: ${gate.run.error}` : '.'}`;
				failRolloutBeforeOrDuring(ctx, workload, project, rows, waiting, slug, what, now, alerts, false);
			}
			continue;
		}
		const overdue = (row: ReplicaRow) => now - (row.rolledAt ?? row.updatedAt) >= timeoutMs;
		// Restarted and not yet confirmed by its node, or placed and not yet up.
		const unsettled = updated.filter((row) => row.appliedVersion !== null || row.status !== 'running');
		const failed = unsettled.find((row) => (row.appliedVersion === null && row.status === 'failed') || overdue(row));
		if (failed) {
			const node = ctx.db.select({ name: nodes.name }).from(nodes).where(eq(nodes.id, failed.nodeId)).get()?.name ?? failed.nodeId;
			const what =
				failed.status === 'failed' && failed.appliedVersion === null
					? `Copy r${failed.replicaIndex} failed on ${node} with the new release.`
					: `Copy r${failed.replicaIndex} on ${node} did not become healthy within ${Math.round(timeoutMs / 1000)} s.`;
			// The previous release is known to work, so it goes back by itself; once. If the
			// rollback fails too, the problem is not the release, and a person has to look.
			const from = workload.rolloutFromDeploymentId;
			if (project && from && !workload.rolloutAuto && ctx.cluster.get().scheduling.autoRollback && copyRelease(ctx, from)) {
				const serving = waiting.length > 0 ? 'The app kept serving on the previous release throughout.' : '';
				const detail = `${what} ${slug} was rolled back to its previous release automatically. ${serving}`.trim();
				ctx.deployments.revertFailedRelease(project as ProjectRow, workload.deploymentId, from, what);
				ctx.db
					.update(workloads)
					.set({ rollbackNote: detail, rollbackAt: now })
					.where(eq(workloads.id, workload.id))
					.run();
				alerts.push({ key: `rollout:${workload.id}`, title: `${slug}: a failed release was rolled back`, detail, severity: 'warning' });
				continue;
			}
			const rest =
				waiting.length > 0
					? `The rollout is paused: ${waiting.length} of ${rows.length} ${waiting.length === 1 ? 'copy still runs' : 'copies still run'} the previous release and ${waiting.length === 1 ? 'keeps' : 'keep'} serving.`
					: 'Every other copy is on the new release.';
			const detail = `${what} ${rest} Roll back, or deploy a fix.`;
			ctx.db
				.update(workloads)
				.set({ rolloutStatus: 'paused', rolloutMessage: detail, updatedAt: now })
				.where(eq(workloads.id, workload.id))
				.run();
			alerts.push({ key: `rollout:${workload.id}`, title: `Rollout of ${slug} paused`, detail, severity: 'warning' });
			continue;
		}
		// One at a time: every copy on the new release is confirmed before the next is touched.
		if (unsettled.length > 0) continue;
		// Canary (H25): the first copies roll and soak, judged on the edge's own counters, before
		// any other copy is touched. The soak clock only starts once every canary copy is up.
		const canary = spec ? ensureCanary(ctx, workload, spec, waiting, rows, now) : null;
		let next: ReplicaRow | undefined = waiting[0];
		if (canary && canary.state === 'soaking') {
			const canaryIds = parseJson<string[]>(canary.copiesJson, []);
			const canaryIdsSet = new Set(canaryIds);
			const canaryRows = rows.filter((row) => canaryIdsSet.has(row.id));
			const canaryWaiting = waiting.filter((row) => canaryIdsSet.has(row.id));
			const canaryUp = canaryRows.length > 0 && canaryRows.every((row) => !waiting.includes(row));
			if (!canaryUp) {
				// Until the last canary copy is serving, every tick restarts the soak clock.
				if (canary.startedAt !== now)
					ctx.db
						.update(deploymentCanaries)
						.set({ startedAt: now, updatedAt: now })
						.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
						.run();
				next = canaryWaiting[0];
				if (!next) continue;
			} else if (project && spec?.rollout) {
				const sample = canarySample(ctx, counters, project, rows, canaryIds, canary.startedAt, now);
				const verdict = judgeCanary({
					rollout: spec.rollout,
					elapsedSeconds: (now - canary.startedAt) / 1000,
					canary: sample.canary,
					baseline: sample.baseline,
				});
				ctx.db
					.update(deploymentCanaries)
					.set({
						state: verdict.verdict === 'wait' ? 'soaking' : verdict.verdict === 'pass' ? 'passed' : 'failed',
						sampleJson: JSON.stringify(sample),
						reason: verdict.reason,
						...(verdict.verdict === 'wait' ? {} : { judgedAt: now }),
						updatedAt: now,
					})
					.where(eq(deploymentCanaries.deploymentId, workload.deploymentId))
					.run();
				if (verdict.verdict === 'wait') continue;
				if (verdict.verdict === 'fail') {
					ctx.projects.bump(workload.orgId);
					// Only the canary copies are on the new release, and they are the ones the judge
					// failed: move the pointers back. Every copy then renders the previous release at
					// once, instead of a second tick still serving the bad canary.
					failRolloutBeforeOrDuring(ctx, workload, project, rows, waiting, slug, `The canary failed: ${verdict.reason}`, now, alerts, false);
					continue;
				}
				ctx.projects.bump(workload.orgId);
				next = waiting[0];
			}
		}
		if (!next) {
			ctx.db
				.update(workloads)
				.set({ rolloutStatus: null, rolloutMessage: null, rolloutFromDeploymentId: null, rolloutAuto: false, updatedAt: now })
				.where(eq(workloads.id, workload.id))
				.run();
			if (workload.rolloutSurge) endSurge(ctx, workload, now);
			continue;
		}
		ctx.projects.bump(workload.orgId);
		ctx.db
			.update(workloadReplicas)
			.set({
				deploymentId: null,
				status: 'pending',
				// The node must be seen converged to this change before `running` counts.
				appliedVersion: ctx.projects.stateVersion(),
				rolledAt: now,
				updatedAt: now,
			})
			.where(eq(workloadReplicas.id, next.id))
			.run();
	}
	return alerts;
}

/** Carry on with a paused rollout: the failed copy is retried, then the rest follow. */
export function resumeRollout(ctx: CoreContext, principal: Principal, project: ProjectRow): void {
	ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
	const workload = ctx.db.select().from(workloads).where(eq(workloads.projectId, project.id)).get();
	if (!workload || workload.rolloutStatus !== 'paused') throw new ConflictError(`"${project.slug}" has no paused rollout.`);
	const now = ctx.now();
	ctx.projects.bump(project.orgId);
	const version = ctx.projects.stateVersion();
	for (const row of ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all()) {
		if (row.deploymentId !== null && row.deploymentId !== workload.deploymentId) continue;
		if (row.status === 'running' && row.appliedVersion === null) continue;
		ctx.db
			.update(workloadReplicas)
			.set({ status: 'pending', appliedVersion: version, rolledAt: now, updatedAt: now })
			.where(eq(workloadReplicas.id, row.id))
			.run();
	}
	ctx.db
		.update(workloads)
		.set({ rolloutStatus: 'rolling', rolloutMessage: null, updatedAt: now })
		.where(eq(workloads.id, workload.id))
		.run();
	// A resumed rollout judges its canary again: a person chose to try it once more.
	ctx.db.delete(deploymentCanaries).where(eq(deploymentCanaries.deploymentId, workload.deploymentId)).run();
	ctx.audit.record({
		principal,
		action: 'workload.rollout_resume',
		resource: 'workload',
		resourceId: workload.id,
		args: { project: project.slug },
		result: 'ok',
	});
}

/** A surge deploy is over: the temporary copy goes and the app is one copy on its node again. */
export function endSurge(ctx: CoreContext, workload: WorkloadRow, now: number): void {
	const rows = ctx.db.select().from(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).all();
	const project = requireProject(ctx, workload.projectId);
	ctx.db.delete(workloadReplicas).where(eq(workloadReplicas.workloadId, workload.id)).run();
	ctx.db
		.update(workloads)
		.set({ rolloutSurge: false, memoryMb: reservedMemoryMb(specOf(ctx, project, workload)), updatedAt: now })
		.where(eq(workloads.id, workload.id))
		.run();
	reconcileEndpoints(ctx, workload.projectId, rows.map((row) => row.nodeId));
	ctx.projects.bump(workload.orgId);
}
