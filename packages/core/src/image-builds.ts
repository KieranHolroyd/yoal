import { and, eq, isNotNull } from 'drizzle-orm';
import { pipelineProjectLinks, projects } from '@yoal/db';
import {
	imageBuildConfigIssue,
	imageBuildWorkflowPath,
	renderImageBuildWorkflow,
	type ImageBuildConfig,
	type Principal,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ValidationError } from './errors.ts';
import { parseJson } from './util.ts';
import type { ProjectRow } from './projects.ts';
import { effectiveRuntime } from './runtime-tier.ts';

/**
 * Dockerfile builds from git (D392). A container project imported from a repository with a
 * Dockerfile gets a pipeline link carrying an image-build config; the pipeline engine renders it
 * as an implicit workflow (`.yoal/workflows/yoal-image-<project>.yml`) beside the repository's
 * own files, so pushes build with the per-job BuildKit sidecar (W6), push to this install's
 * registry and deploy the digest with `yoal/deploy`. Builds of untrusted code keep every pipeline
 * boundary: the job container, the sidecar's own user namespace and its trust-scoped cache.
 */

/** Whether this install can build images for a Dockerfile import, and why not. */
export function imageBuildsAvailable(ctx: CoreContext): { available: boolean; reason: string | null } {
	if (!ctx.registry.enabled())
		return { available: false, reason: 'Turn on the registry in System → Image registry to build Dockerfiles here.' };
	return { available: true, reason: null };
}

/** The registry repository a project's image goes to: `<org slug>/<project slug>`. */
export function imageRepositoryFor(ctx: CoreContext, project: Pick<ProjectRow, 'orgId' | 'slug'>): string {
	const org = ctx.sqlite.query<{ slug: string }, [string]>('SELECT slug FROM organization WHERE id = ? LIMIT 1').get(project.orgId)?.slug;
	if (!org) throw new ValidationError('The organisation has no slug, so its images have no registry name.');
	return `${org.toLowerCase()}/${project.slug}`;
}

/** Store the image-build config on the project's link to a pipeline repository. */
export function saveImageBuild(ctx: CoreContext, repositoryId: string, projectId: string, config: ImageBuildConfig): void {
	const issue = imageBuildConfigIssue(config);
	if (issue) throw new ValidationError(issue);
	ctx.db
		.update(pipelineProjectLinks)
		.set({ imageBuildJson: JSON.stringify(config) })
		.where(and(eq(pipelineProjectLinks.repositoryId, repositoryId), eq(pipelineProjectLinks.projectId, projectId)))
		.run();
}

/**
 * The implicit workflows of one pipeline repository, for the engine to add to the files a runner
 * read at the trigger's commit. Links to deleted or non-container projects render nothing.
 */
export function implicitImageWorkflows(ctx: CoreContext, repositoryId: string): Array<{ path: string; content: string }> {
	const rows = ctx.db
		.select({ json: pipelineProjectLinks.imageBuildJson, project: projects })
		.from(pipelineProjectLinks)
		.innerJoin(projects, eq(projects.id, pipelineProjectLinks.projectId))
		.where(and(eq(pipelineProjectLinks.repositoryId, repositoryId), isNotNull(pipelineProjectLinks.imageBuildJson)))
		.all();
	const files: Array<{ path: string; content: string }> = [];
	for (const row of rows) {
		if (row.project.deletedAt || effectiveRuntime(row.project) !== 'container') continue;
		const config = parseJson<ImageBuildConfig | null>(row.json, null);
		// The slug may have changed since import; the link follows the project.
		if (!config) continue;
		try {
			files.push({ path: imageBuildWorkflowPath(row.project.slug), content: renderImageBuildWorkflow({ ...config, project: row.project.slug }) });
		} catch (error) {
			console.warn(`[pipelines] ${row.project.slug}: image workflow skipped: ${(error as Error).message}`);
		}
	}
	return files;
}

/** Merge implicit workflows under the committed ones; a committed file at the same path wins. */
export function withImplicitWorkflows<T extends { path: string; content: string }>(
	committed: T[],
	implicit: Array<{ path: string; content: string }>,
): Array<T | { path: string; content: string }> {
	const taken = new Set(committed.map((file) => file.path.toLowerCase()));
	return [...committed, ...implicit.filter((file) => !taken.has(file.path.toLowerCase()))];
}

/** For audit and views: whether a principal may set up an image build for a project. */
export function requireImageBuildPermissions(ctx: CoreContext, principal: Principal, project: ProjectRow): void {
	ctx.iam.require(principal, 'build:create', { type: 'project', id: project.id });
	ctx.iam.require(principal, 'deployment:promote', { type: 'project', id: project.id });
}
