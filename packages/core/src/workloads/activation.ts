/**
 * Activation: the decrypted env, files, registry credentials and identity a copy gets on the node
 * that runs it.
 */
import { and, eq } from 'drizzle-orm';
import { workloadReplicas, workloads } from '@yoal/db';
import {
	parseWorkloadReplicaId,
	STORAGE_STS_CAPABILITY,
	WORKLOAD_IDENTITY_AUDIENCE,
	WORKLOAD_IDENTITY_CAPABILITY,
	WORKLOAD_IDENTITY_MOUNT_PATH,
	WORKLOAD_IDENTITY_TOKEN_ENV,
	WORKLOAD_IDENTITY_URL_ENV,
	workloadIdentityUrl,
	type WorkloadActivation,
	type WorkloadIdentityResponse,
	type WorkloadSpec,
} from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { CoreError, NotFoundError, ValidationError } from '../errors.ts';
import { workloadGetsIdentity } from '../iam/workload-identity.ts';
import type { ProjectRow } from '../projects.ts';
import type { WorkloadRow } from './types.ts';
import { activationVersion } from './pure.ts';
import { attachmentsVersion } from './attachments.ts';
import { copyRelease } from './copies.ts';
import { nodeHasCapability } from './nodes.ts';
import { specOf, requireProject } from './spec.ts';

const RUNNER_MESSAGE_PREFIX = 'Runner: ';

/**
 * Decrypted values for one workload. The node token must own the workload's node; the payload
 * is never cached on disk by the agent.
 */
export function workloadActivation(ctx: CoreContext, nodeId: string, desiredId: string): WorkloadActivation {
	// Read replicas (`db_dbr_…`) carry the database prefix too, so route them first (C7).
	if (ctx.databaseReplicas.isReplicaWorkloadId(desiredId))
		return ctx.databaseReplicas.activation(nodeId, desiredId);
	if (ctx.databases.isDatabaseId(desiredId)) return ctx.databases.activation(nodeId, desiredId);
	if (ctx.storage.isStorageId(desiredId)) return ctx.storage.activation(nodeId, desiredId);
	if (ctx.brokers.isBrokerId(desiredId)) return ctx.brokers.activation(nodeId, desiredId);
	if (ctx.ai.isAiServerId(desiredId)) return ctx.ai.activation(nodeId, desiredId);
	if (ctx.kubernetes.isMachineId(desiredId)) return ctx.kubernetes.activation(nodeId, desiredId);
	if (ctx.registry.isRegistryId(desiredId)) return ctx.registry.activation(nodeId, desiredId);
	if (ctx.cloudShells.isShellId(desiredId)) return ctx.cloudShells.activation(nodeId, desiredId);
	const { workloadId, replica } = parseWorkloadReplicaId(desiredId);
	const row = ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
	if (!row) throw new NotFoundError('Workload');
	assertWorkloadOnNode(ctx, row, workloadId, replica, nodeId);
	const project = requireProject(ctx, row.projectId);
	// A copy a rollout has not reached yet is activated with the release it still runs.
	const copy = ctx.db
		.select()
		.from(workloadReplicas)
		.where(
			and(
				eq(workloadReplicas.workloadId, workloadId),
				eq(workloadReplicas.replicaIndex, replica),
				eq(workloadReplicas.nodeId, nodeId),
			),
		)
		.get();
	const previous = copy?.deploymentId && copy.deploymentId !== row.deploymentId ? copyRelease(ctx, copy.deploymentId) : null;
	const spec = previous?.spec ?? specOf(ctx, project, row);
	const deploymentId = previous?.deployment.id ?? row.deploymentId;
	if (!copy && replica >= spec.replicas) throw new NotFoundError('Workload replica');
	return activationPayload(ctx, nodeId, row, project, spec, deploymentId, desiredId);
}

/**
 * The activation a release-command run gets (HA-PLAN H25): the new release's environment and
 * secrets, as a copy of that release would get them on this node. The node holds the run lease,
 * not necessarily a workload copy of its own, so this does not assert copy placement; the
 * scheduler only serves a run to the node it leased it to.
 */
export function releaseActivation(ctx: CoreContext, nodeId: string, workloadId: string, releaseId: string): WorkloadActivation {
	const row = ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
	if (!row) throw new NotFoundError('Workload');
	const release = copyRelease(ctx, releaseId);
	if (!release || release.deployment.projectId !== row.projectId) throw new NotFoundError('Release');
	const project = requireProject(ctx, row.projectId);
	return activationPayload(ctx, nodeId, row, project, release.spec, releaseId, workloadId);
}

/** The env, files and registry credentials one spec gets on one node. */
export function activationPayload(
	ctx: CoreContext,
	nodeId: string,
	row: WorkloadRow,
	project: ProjectRow,
	spec: WorkloadSpec,
	deploymentId: string | null,
	desiredId: string,
): WorkloadActivation {
	const appErrorEnv = ctx.appErrors.consumerEnv(row.projectId);
	if (appErrorEnv.SENTRY_DSN && deploymentId) {
		appErrorEnv.SENTRY_RELEASE = deploymentId;
		appErrorEnv.SENTRY_ENVIRONMENT = project.productionDeploymentId === deploymentId ? 'production' : 'preview';
	}
	// Attached database, storage and broker connection values sit under the spec's own env and secrets (D56, S4, D111).
	const env: Record<string, string> = {
		...ctx.email.consumerEnv(row.projectId),
		// The node that asks is the node the copy runs on: its loopback endpoints, not copy 0's.
		...ctx.brokers.consumerEnv(row.projectId, nodeId, spec.runtime),
		...ctx.ai.consumerEnv(row.projectId, nodeId, spec.runtime),
		...ctx.storage.consumerEnv(row.projectId, nodeId, spec.runtime),
		...ctx.databases.consumerEnv(row.projectId, nodeId, spec.runtime),
		...ctx.userPools.consumerEnv(row.projectId),
		...appErrorEnv,
		...spec.env,
	};
	const files: Record<string, string> = {};
	// A compose service may name secrets the top-level workload does not; resolve the union.
	const secretNames = new Set(spec.secrets.map((ref) => ref.name));
	for (const service of spec.compose?.services ?? []) for (const name of service.secrets) secretNames.add(name);
	for (const ref of spec.secrets) {
		const value = ctx.secrets.getValue(row.orgId, ref.name, ref.version, row.projectId);
		if (!value) continue;
		if (ref.delivery === 'file') files[ref.name] = value.value;
		else env[ref.name] = value.value;
	}
	// Compose services declare names only (secrets are delivered as env for containers).
	for (const name of secretNames) {
		if (Object.hasOwn(env, name)) continue;
		const value = ctx.secrets.getValue(row.orgId, name, undefined, row.projectId);
		if (value) env[name] = value.value;
	}
	// Containers pull with the org's credential for the image's registry (R2), if it has one.
	const registryAuth =
		spec.runtime === 'container'
			? ctx.registryCredentials.authForImage(row.orgId, spec.image, desiredId)
			: spec.compose
				? [
						...new Map(
							spec.compose.services.flatMap((service) =>
								ctx.registryCredentials
									.authForImage(row.orgId, service.image, `${desiredId}--${service.name}`)
									.map((entry) => [`${entry.registry}:${entry.username}`, entry] as const),
							),
						).values(),
					]
				: [];
	return {
		workloadId: desiredId,
		activationVersion: activationVersion(spec, attachmentsVersion(ctx, row.projectId, nodeId, spec.runtime, row.orgId, spec)),
		env,
		files,
		...(registryAuth.length > 0 ? { registryAuth } : {}),
	};
}

/**
 * The activation the agent endpoint serves. A runner replica additionally gets a fresh,
 * single-use JIT config on every call (D91): the agent only asks again after the replica's
 * container exited, so each job runs on a newly registered runner.
 */
export async function activationFor(ctx: CoreContext, nodeId: string, desiredId: string): Promise<WorkloadActivation> {
	const activation = workloadActivation(ctx, nodeId, desiredId);
	const { workloadId, replica } = parseWorkloadReplicaId(desiredId);
	const row = ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
	if (!row) return activation;
	const project = requireProject(ctx, row.projectId);
	const spec = specOf(ctx, project, row);
	if (spec.runner) {
		try {
			const env = await ctx.githubRunners.mintJitConfig({
				orgId: row.orgId,
				projectId: row.projectId,
				projectSlug: project.slug,
				workloadId: row.id,
				replica,
				runner: spec.runner,
			});
			if (row.message?.startsWith(RUNNER_MESSAGE_PREFIX)) ctx.githubRunners.noteFailure(row.id, null);
			return { ...activation, env: { ...activation.env, ...env } };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			ctx.githubRunners.noteFailure(row.id, `${RUNNER_MESSAGE_PREFIX}${message}`.slice(0, 500));
			throw error;
		}
	}
	if (!workloadGetsIdentity(spec) || !nodeHasCapability(ctx, nodeId, WORKLOAD_IDENTITY_CAPABILITY))
		return activation;
	const identity = await ctx.workloadIdentity.activation(row.id, WORKLOAD_IDENTITY_AUDIENCE);
	// Identity is only for process and container workloads; compose returns before this.
	const identityUrl = workloadIdentityUrl(spec.runtime === 'process' ? 'process' : 'container');
	// Attached storage gets short-lived STS credentials when the node understands them. Any
	// failure keeps the sealed attachment key already present in `activation.env` (IAM.md §7.4).
	const storage = await ctx.storage.workloadConsumerEnv(
		{ kind: 'workload', userId: row.id, orgId: row.orgId, role: 'viewer', permissions: new Set() },
		row.projectId,
		row.nodeId,
		spec.runtime,
		{ sts: nodeHasCapability(ctx, nodeId, STORAGE_STS_CAPABILITY) },
	);
	return {
		...activation,
		env: {
			...activation.env,
			...storage.env,
			// Platform values win over the user's environment: the token file is the workload's,
			// and the metadata endpoint is how it refreshes it.
			[WORKLOAD_IDENTITY_TOKEN_ENV]: WORKLOAD_IDENTITY_MOUNT_PATH,
			...(identityUrl ? { [WORKLOAD_IDENTITY_URL_ENV]: identityUrl } : {}),
		},
		identity,
		...(storage.sts.length > 0 ? { storageSts: storage.sts } : {}),
	};
}

/**
 * Mint a token for one workload on this node, for the agent's metadata endpoint. The node token
 * has already proved which node is asking, and this checks the workload is placed there.
 */
export async function identityFor(
	ctx: CoreContext,
	nodeId: string,
	desiredId: string,
	audience: string = WORKLOAD_IDENTITY_AUDIENCE,
): Promise<WorkloadIdentityResponse> {
	const { workloadId, replica } = parseWorkloadReplicaId(desiredId);
	const row = ctx.db.select().from(workloads).where(eq(workloads.id, workloadId)).get();
	if (!row) throw new NotFoundError('Workload');
	assertWorkloadOnNode(ctx, row, workloadId, replica, nodeId);
	const project = requireProject(ctx, row.projectId);
	const spec = specOf(ctx, project, row);
	if (replica >= spec.replicas) throw new NotFoundError('Workload replica');
	if (!workloadGetsIdentity(spec) || !nodeHasCapability(ctx, nodeId, WORKLOAD_IDENTITY_CAPABILITY))
		throw new ValidationError('This workload does not use workload identity.');
	return ctx.workloadIdentity.response(row.id, audience);
}

/** A spread copy (C4) lives on its own node; a copy re-placed by failover keeps its index. */
export function assertWorkloadOnNode(
	ctx: CoreContext,
	row: WorkloadRow,
	workloadId: string,
	replica: number,
	nodeId: string,
): void {
	if (row.nodeId === nodeId || row.movingFromNodeId === nodeId) return;
	const spreadCopy = ctx.db
		.select({ id: workloadReplicas.id })
		.from(workloadReplicas)
		.where(
			and(
				eq(workloadReplicas.workloadId, workloadId),
				eq(workloadReplicas.replicaIndex, replica),
				eq(workloadReplicas.nodeId, nodeId),
			),
		)
		.get();
	if (!spreadCopy) throw new CoreError('forbidden', 'This workload is placed on another node.', 403);
}
