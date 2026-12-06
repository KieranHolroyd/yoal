import { and, eq, inArray, sql } from 'drizzle-orm';
import { deployments, releases, workloads } from '@yoal/db';
import {
	parseWorkloadReplicaId,
	resolvedStopSettings,
	workloadSpecSchema,
	type DesiredState,
	type WorkloadDesired,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import { parseJson } from '../util.ts';
import { DesiredStatePart } from './context.ts';

/** Releases and workloads: what this node downloads and runs, and the volumes it mounts for them. */
export class ReleaseState extends DesiredStatePart {
	/** A process worker has no route, but the node running it still needs its active releases. */
	addWorkerReleases(projectId: string, releaseShas: Set<string>): void {
		for (const row of this.ctx.db
			.select({ sha256: releases.sha256 })
			.from(deployments)
			.innerJoin(releases, eq(releases.id, deployments.releaseId))
			.where(and(eq(deployments.projectId, projectId), eq(deployments.status, 'active')))
			.all()) {
			releaseShas.add(row.sha256);
		}
	}

	/** Each release this node holds, with a presigned URL to fetch it. */
	async releaseSpecs(releaseShas: Set<string>): Promise<DesiredState['releases']> {
		if (releaseShas.size === 0) return [];
		const releaseRows = this.ctx.db
			.select({
				sha256: releases.sha256,
				sizeBytes: releases.sizeBytes,
				fileCount: releases.fileCount,
				precompressed: releases.precompressed,
				objectKey: releases.objectKey,
			})
			.from(releases)
			.where(inArray(releases.sha256, [...releaseShas]))
			.orderBy(sql`releases.rowid`)
			.all();
		return Promise.all(
			releaseRows.map(async (release) => ({
				sha256: release.sha256,
				sizeBytes: release.sizeBytes,
				fileCount: release.fileCount,
				precompressed: release.precompressed,
				url: await this.ctx.objectStore.presignGet(release.objectKey, 3600),
			})),
		);
	}

	/** Every workload placed on this node, from every service that runs one. */
	workloads(): DesiredState['workloads'] {
		const { node } = this.state;
		// Managed databases ride the workload list as container workloads with a database profile.
		const all = [
			...this.ctx.workloads.desiredForNode(node.id),
			...this.ctx.databases.desiredForNode(node.id),
			// Postgres read replicas are their own database-profile workloads (C7).
			...this.ctx.databaseReplicas.desiredForNode(node.id),
			...this.ctx.storage.desiredForNode(node.id),
			...this.ctx.brokers.desiredForNode(node.id),
			...this.ctx.ai.desiredForNode(node.id),
			// Kubernetes machines (docs/KUBERNETES.md).
			...this.ctx.kubernetes.desiredForNode(node.id),
			// The platform registry (docs/REGISTRY.md G1) on its node.
			...this.ctx.registry.desiredForNode(node.id),
			// People's running cloud shells (D236).
			...this.ctx.cloudShells.desiredForNode(node.id),
		];
		if (!featureEnabled(this.ctx.config, 'RELEASE_PHASE')) return all;
		// HA-PLAN H25: readiness, drain and stop fields are rendered only while the flag is on (and
		// the capability gate then removes them for a node without `release-phase`). Defaults are
		// materialised here, so the agent never has to guess whether a missing field means "off"
		// or "today's value": off has no field, on has one.
		const specs = new Map<string, ReturnType<typeof workloadSpecSchema.parse>>();
		const workloadIds = [...new Set(all.map((workload) => parseWorkloadReplicaId(workload.id).workloadId))];
		if (workloadIds.length === 0) return all;
		for (const row of this.ctx.db
			.select({ id: workloads.id, specJson: workloads.specJson })
			.from(workloads)
			.where(inArray(workloads.id, workloadIds))
			.all()) {
			const parsed = workloadSpecSchema.safeParse(parseJson<unknown>(row.specJson, null));
			if (parsed.success) specs.set(row.id, parsed.data);
		}
		return all.map((workload) => {
			const spec = specs.get(parseWorkloadReplicaId(workload.id).workloadId);
			if (!spec) return workload;
			const stop = resolvedStopSettings(spec);
			const decorated: WorkloadDesired = {
				...workload,
				...(spec.readinessPath ? { readinessPath: spec.readinessPath } : {}),
				drainSeconds: stop.drainSeconds,
				stopTimeoutSeconds: stop.stopTimeoutSeconds,
			};
			return decorated;
		});
	}

	/** Disks, shares and their mounts. */
	volumes(): Pick<
		DesiredState,
		'volumes' | 'shareMounts' | 'shareUnmounts' | 'diskMounts' | 'diskUnmounts' | 'volumeProfileTasks'
	> {
		const { node } = this.state;
		return {
			volumes: this.ctx.disks.desiredForNode(node.id),
			shareMounts: this.ctx.shares.mountsForNode(node.id),
			shareUnmounts: this.ctx.shares.unmountsForNode(node.id),
			diskMounts: this.ctx.disks.mountsForNode(node.id),
			diskUnmounts: this.ctx.disks.unmountsForNode(node.id),
			volumeProfileTasks: this.ctx.disks.profileTasksForNode(node.id),
		};
	}

	/** App-volume usage, purges and snapshot/restore tasks (docs/VOLUMES.md). */
	async appVolumes(): Promise<Pick<DesiredState, 'appVolumes' | 'appVolumePurges' | 'appVolumeTasks'>> {
		const { node } = this.state;
		return {
			appVolumes: this.ctx.appVolumes.lifecycle.volumesForNode(node.id),
			appVolumePurges: this.ctx.appVolumes.lifecycle.purgesForNode(node.id),
			appVolumeTasks: await this.ctx.appVolumes.lifecycle.tasksForNode(node.id),
		};
	}
}
