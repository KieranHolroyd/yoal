/**
 * Desired state for agents: the workloads one node should run (public spec fields and secret
 * references only), and the images it should pull ahead of time.
 */
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { deployments, projects, releases, workloadReplicas, workloads } from '@yoal/db';
import {
	orgNetworkName,
	idleStopApplies,
	WORKLOAD_IDENTITY_CAPABILITY,
	workloadReplicaId,
	type ImagePrePull,
	type WorkloadDesired,
	type WorkloadSpec,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { workloadGetsIdentity } from '../iam/workload-identity.ts';
import type { ProjectRow } from '../projects.ts';
import type { WorkloadRow } from './types.ts';
import { upstreamFor, activationVersion, desiredImage, desiredCompose } from './pure.ts';
import { attachmentsVersion } from './attachments.ts';
import { copyCandidates } from './candidates.ts';
import { copyPlacements, copyRelease, awaitingRelease as isAwaitingRelease } from './copies.ts';
import { runLeaseSeconds } from './moves.ts';
import { nodeHasCapability } from './nodes.ts';
import { specOf } from './spec.ts';

/** Desired state for one node, including only public spec fields and secret references. */
export function desiredForNode(ctx: CoreContext, nodeId: string): WorkloadDesired[] {
	const replicaRows = ctx.db
		.select()
		.from(workloadReplicas)
		.where(eq(workloadReplicas.nodeId, nodeId))
		.all();
	const replicaWorkloadIds = [...new Set(replicaRows.map((row) => row.workloadId))];
	const rows = ctx.db
		.select({ workload: workloads, project: projects, deployment: deployments })
		.from(workloads)
		.innerJoin(projects, eq(projects.id, workloads.projectId))
		.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
		.where(
			and(
				or(
					eq(workloads.nodeId, nodeId),
					// A surge move: the old node keeps its copy until the new one reports running.
					eq(workloads.movingFromNodeId, nodeId),
					replicaWorkloadIds.length > 0 ? inArray(workloads.id, replicaWorkloadIds) : sql`0`,
				),
				isNull(projects.deletedAt),
				eq(deployments.status, 'active'),
			),
		)
		.all();

	// Apps whose database is moving stay listed but stopped, so the agent keeps their state (D97).
	const quiesced = ctx.moves.quiescedProjectIds();
	// A suspended or deleting org's apps stay listed but stopped, like a quiesced app, so the
	// agent keeps their containers and data until an unsuspend or the purge (docs/ORGANISATIONS.md O10).
	const inactiveOrgs = ctx.orgs.inactiveOrgIds();
	const identityNode = nodeHasCapability(ctx, nodeId, WORKLOAD_IDENTITY_CAPABILITY);
	return rows.flatMap(({ workload, project, deployment: current }) => {
		const currentSpec = specOf(ctx, project, workload);
		// A release command holds the new release back (H25, I16): until it succeeds every copy
		// keeps the deployment before, and a first deploy with no old copy renders nothing, so
		// the app cannot start ahead of its migrations.
		const awaitingRelease = isAwaitingRelease(ctx, workload, currentSpec);
		// Normally the rollout records the release the copies still run. If that pointer was
		// pruned, fall back to the deployment on the copies themselves, so a gated rollout never
		// blanks an app that has something running.
		const held = awaitingRelease ? copyRelease(ctx, workload.rolloutFromDeploymentId) ?? heldCopyRelease(ctx, workload) : null;
		// Nothing to hold and nothing running: a first deploy awaits its command with no copies.
		if (awaitingRelease && !held) return [];
		const released = held?.deployment ?? current;
		const releasedSpec = held?.spec ?? currentSpec;
		const isolated = featureEnabled(ctx.config, 'ORG_NETWORKS');
		const volumes = ctx.appVolumes.mountsForWorkload(workload.id);
		// One copy of this workload as it should run on this node, on the given release. Every
		// copy runs the workload's own deployment except, mid-rollout, the ones not reached yet.
		const render = (deployment: typeof current, spec: WorkloadSpec, cpus: number): WorkloadDesired => {
			const release = ctx.db
				.select({ sha256: releases.sha256 })
				.from(releases)
				.where(eq(releases.id, deployment.releaseId))
				.get();
			const worker = spec.ingress === 'none';
			const addHosts = spec.runtime === 'container' ? ctx.databases.containerAddHosts(project.id, nodeId) : [];
			return {
				id: workload.id,
				projectId: project.id,
				projectSlug: project.slug,
				deploymentId: deployment.id,
				...(isolated ? { orgId: project.orgId, networkName: orgNetworkName(project.orgId) } : {}),
				runtime: spec.runtime,
				// Desired, not observed. The row's status is the agent's last report; echoing a
				// reported `stopped` back (an idle-stopped function, a crashed unit) makes the agent
				// remove the units, so the socket stops listening and the app never cold-starts again.
				status: quiesced.has(project.id) || inactiveOrgs.has(project.orgId) ? 'stopped' : 'running',
				release: release?.sha256 ?? null,
				...(spec.command ? { command: spec.command } : {}),
				// Node apps only (D125): every Bun workload's desired state stays byte-for-byte the same.
				...(spec.runtime === 'process' && spec.engine === 'node' ? { engine: 'node' as const } : {}),
				...(spec.image ? { image: desiredImage(spec) } : {}),
				// A function owns a socket per replica (phase 4). Replica 0 keeps the workload id, so
				// a single-host function dials `<workload-id>.sock`, matching the helper's socket unit.
				upstream:
					spec.runtime === 'function'
						? upstreamFor(workload.id, spec)
						: (workload.upstream ?? upstreamFor(project.id, spec)),
				// The row holds the whole reservation (D90); each unit is capped at one replica's share.
				memoryMb: spec.memoryMb,
				cpus,
				port: spec.port,
				healthPath: spec.healthPath,
				// D381: only when set, so every other workload's desired state is unchanged. The
				// capability gate strips `readinessPath` unless RELEASE_PHASE and `release-phase` hold.
				...(spec.readinessPath && !worker ? { readinessPath: spec.readinessPath } : {}),
				...(spec.healthTimeoutSeconds !== undefined ? { healthTimeoutSeconds: spec.healthTimeoutSeconds } : {}),
				...(spec.healthIntervalSeconds !== undefined ? { healthIntervalSeconds: spec.healthIntervalSeconds } : {}),
				socketActivation: worker || spec.runtime === 'compose' ? false : spec.socketActivation,
				// Scale to zero for process apps (D121); only sent when it applies, so every other
				// workload's desired state is byte-for-byte what it was.
				// Only while the app runs one copy (D474): an autoscaled app scales down to one first.
				...(spec.idleStopSeconds && idleStopApplies(spec) ? { idleStopSeconds: spec.idleStopSeconds } : {}),
				// Rendered for the node that asks: attachments resolve to that node's loopback
				// endpoints, and a copy still running on the node it is leaving keeps its version.
				activationVersion: activationVersion(
					spec,
					attachmentsVersion(ctx, project.id, nodeId, spec.runtime, project.orgId, spec),
				),
				env: spec.env,
				secrets: spec.secrets,
				dataSizeMb: spec.data?.sizeMb ?? null,
				...(volumes.length > 0 ? { volumes } : {}),
				...(addHosts.length > 0 ? { addHosts } : {}),
				...(worker ? { ingress: 'none' as const } : {}),
				...(spec.runner ? { runner: { provider: 'github' as const } } : {}),
				...(spec.function ? { function: spec.function } : {}),
				// Compose services, volumes and routes. Host ports were assigned at deploy time, and
				// each service runs the digest its deploy resolved (sent as the image reference).
				...(spec.compose ? { compose: desiredCompose(spec.compose) } : {}),
				// A marker only; the token arrives through activation. Old agents never see it.
				...(identityNode && workloadGetsIdentity(spec) ? { identity: true as const } : {}),
			};
		};
		const spec = releasedSpec;
		const base = render(released, spec, workload.cpus);
		// A spread workload carries only the copies assigned to this node (C4).
		const assigned = replicaRows.filter((row) => row.workloadId === workload.id);
		if (assigned.length > 0) {
			return assigned.map((row) => {
				const id = workloadReplicaId(workload.id, row.replicaIndex);
				// Not yet reached by a rollout: this copy still runs the release before.
				const previous = row.deploymentId && row.deploymentId !== released.id ? copyRelease(ctx, row.deploymentId) : null;
				const copy = previous ? render(previous.deployment, previous.spec, Math.round(previous.spec.cpus)) : base;
				const copySpec = previous?.spec ?? spec;
				return {
					...copy,
					id,
					...(copySpec.runtime === 'function' ? { upstream: upstreamFor(id, copySpec) } : {}),
					replica: { index: row.replicaIndex },
				};
			});
		}
		// Plain single-copy workloads keep exactly the desired state they had before plan 21. A lone
		// worker that may be restarted elsewhere carries the lease that makes that safe (§8.4).
		if (spec.replicas === 1 && !spec.runner) {
			const ttlSeconds = runLeaseSeconds(ctx, project, workload, spec);
			return [ttlSeconds === null ? base : { ...base, runLease: { ttlSeconds } }];
		}
		return Array.from({ length: spec.replicas }, (_, index) => {
			const id = workloadReplicaId(workload.id, index);
			return {
				...base,
				id,
				// Each replica gets its own socket and therefore its own workerd host.
				...(spec.runtime === 'function' ? { upstream: upstreamFor(id, spec) } : {}),
				replica: { index },
			};
		});
	});
}

/**
 * The release a gated workload's copies still run when the rollout's pointer is gone: the
 * lowest-indexed copy that names an old, still-runnable deployment. Never a copy with no
 * deployment of its own (that would be the held release) and never the held release itself.
 */
export function heldCopyRelease(ctx: CoreContext, workload: WorkloadRow): ReturnType<typeof copyRelease> {
	const rows = ctx.db
		.select({ deploymentId: workloadReplicas.deploymentId })
		.from(workloadReplicas)
		.where(and(eq(workloadReplicas.workloadId, workload.id), isNotNull(workloadReplicas.deploymentId)))
		.orderBy(workloadReplicas.replicaIndex)
		.all();
	for (const row of rows) {
		if (row.deploymentId === workload.deploymentId) continue;
		const release = copyRelease(ctx, row.deploymentId);
		if (release) return release;
	}
	return null;
}

/**
 * Container images this node should pull now, so a rollout or a failover onto it does not wait
 * for the pull (HA-PLAN H25 "image pre-pull"). Only the new release's image, and only for a node
 * that holds a copy of the app or could take one while the app is rolling; nothing runs and no
 * credentials are carried here (the agent pulls under the app's own registry identity).
 */
export function imagePrePullsForNode(ctx: CoreContext, nodeId: string): ImagePrePull[] {
	if (!featureEnabled(ctx.config, 'RELEASE_PHASE')) return [];
	const pulls: ImagePrePull[] = [];
	const rows = ctx.db
		.select({ workload: workloads, project: projects })
		.from(workloads)
		.innerJoin(projects, eq(projects.id, workloads.projectId))
		.innerJoin(deployments, eq(deployments.id, workloads.deploymentId))
		.where(and(isNull(projects.deletedAt), eq(deployments.status, 'active')))
		.all();
	for (const { workload, project } of rows) {
		if (pulls.length >= 200) break;
		const spec = specOf(ctx, project as ProjectRow, workload);
		if (spec.runtime !== 'container' || !spec.image) continue;
		const image = desiredImage(spec);
		if (!image) continue;
		// `copyPlacements` synthesises the single-copy shape when there are no replica rows,
		// which is exactly the steady state of the apps that need a failover reserve.
		const copies = copyPlacements(ctx, workload);
		const here = copies.find((copy) => copy.nodeId === nodeId);
		const rolling = workload.rolloutStatus === 'rolling';
		if (here) {
			// Already on this image: nothing to pull. The release a copy runs is on its replica row;
			// a workload without rows has a single copy on the workload's own deployment.
			const hereDeployment =
				ctx.db
					.select({ deploymentId: workloadReplicas.deploymentId })
					.from(workloadReplicas)
					.where(and(eq(workloadReplicas.workloadId, workload.id), eq(workloadReplicas.nodeId, nodeId)))
					.get()?.deploymentId ?? null;
			const running = hereDeployment && hereDeployment !== workload.deploymentId ? copyRelease(ctx, hereDeployment) : null;
			if (running && desiredImage(running.spec) === image) continue;
			pulls.push({ workloadId: workload.id, image });
			continue;
		}
		// A spread set has another copy to serve while this one moves, so its reserve is only
		// needed during a rollout. A single-copy app has no such copy: every eligible node is
		// its failover reserve, and the image must be there before the node that dies does.
		if (!rolling && copies.length !== 1) continue;
		// The failover reserve: one possible destination for a copy while the app rolls or if
		// its only node is lost (HA-PLAN H28).
		const candidate = copyCandidates(ctx, project as ProjectRow, spec, workload.id).find((node) => node.id === nodeId);
		if (candidate) pulls.push({ workloadId: workload.id, image });
	}
	return pulls;
}
