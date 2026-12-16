/**
 * A project's attached databases, private storage, brokers and AI servers: where they pin the app,
 * and the fingerprint they add to the activation version.
 */
import { eq } from 'drizzle-orm';
import { workloads } from '@yoal/db';
import type { WorkloadRuntime, WorkloadSpec } from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { ValidationError } from '../errors.ts';
import { sha256Hex } from '../util.ts';
import type { ProjectRow } from '../projects.ts';

/**
 * The node a project must run on because of its attached databases, private storage and
 * brokers, or null when nothing pins it. Throws when they live on different nodes.
 */
export function attachmentNode(ctx: CoreContext, projectId: string): string | null {
	const nodeIds = [
		...new Set(
			[
				ctx.databases.requiredNode(projectId),
				ctx.storage.requiredNode(projectId),
				ctx.brokers.requiredNode(projectId),
				ctx.ai.requiredNode(projectId),
			].filter((id): id is string => id !== null),
		),
	];
	if (nodeIds.length > 1)
		throw new ValidationError(
			'Attached databases, private storage and brokers live on different nodes; detach one, or make the storage public.',
		);
	return nodeIds[0] ?? null;
}

/** True when the project consumes a database, private storage or a broker. */
export function hasAttachments(ctx: CoreContext, projectId: string): boolean {
	return (
		ctx.databases.requiredNode(projectId) !== null ||
		ctx.storage.requiredNode(projectId) !== null ||
		ctx.brokers.requiredNode(projectId) !== null
	);
}

/** Whether a container app may leave its database's node through endpoint gateways (H24). */
export function gatewayCrossNode(ctx: CoreContext, project: ProjectRow, spec: WorkloadSpec): boolean {
	if (!featureEnabled(ctx.config, 'ENDPOINTS_GATEWAY') || !featureEnabled(ctx.config, 'SERVICE_ENDPOINTS'))
		return false;
	if (spec.runtime !== 'container') return false;
	try {
		return ctx.databases.requiredNode(project.id) !== null;
	} catch {
		return false;
	}
}

/**
 * Attachment fingerprint for the activation version. Databases alone keep their existing
 * fingerprint, and projects with no attachments keep the plain spec hash (no restart on upgrade).
 * Secret references add the version each one resolves to, so saving a new secret value restarts
 * the app with it; a spec without secret references keeps its hash.
 */
export function attachmentsVersion(
	ctx: CoreContext,
	projectId: string,
	nodeId: string | null,
	runtime: WorkloadRuntime,
	orgId: string,
	spec: WorkloadSpec,
): string {
	return [
		ctx.databases.consumerVersion(projectId, nodeId, runtime),
		ctx.storage.consumerVersion(projectId, nodeId, runtime),
		ctx.brokers.consumerVersion(projectId, nodeId, runtime),
		ctx.ai.consumerVersion(projectId, nodeId, runtime),
		ctx.userPools.consumerVersion(projectId),
		ctx.email.consumerVersion(projectId),
		ctx.appVolumes.projectVersion(projectId),
		secretsVersion(ctx, orgId, projectId, spec),
		restartVersion(ctx, projectId),
	]
		.filter(Boolean)
		.join(':');
}

/** A console restart (D127) bumps this; zero adds nothing, so existing hashes stay put. */
export function restartVersion(ctx: CoreContext, projectId: string): string {
	const generation =
		ctx.db
			.select({ generation: workloads.restartGeneration })
			.from(workloads)
			.where(eq(workloads.projectId, projectId))
			.get()?.generation ?? 0;
	return generation > 0 ? `restart:${generation}` : '';
}

export function secretsVersion(ctx: CoreContext, orgId: string, projectId: string, spec: WorkloadSpec): string {
	if (spec.secrets.length === 0) return '';
	const resolved = spec.secrets.map((ref) => {
		const found = ctx.secrets.resolve(orgId, projectId, ref.name);
		const version = ref.version ?? found?.versions[0] ?? 0;
		return `${ref.name}=${found?.scope ?? 'missing'}@${version}`;
	});
	return `secrets:${sha256Hex(resolved.join(','))}`;
}
