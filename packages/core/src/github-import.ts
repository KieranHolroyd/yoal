import {
	composeFileIn,
	detectBuild,
	DETECT_TEXT_FILES,
	githubImportDetectSchema,
	githubImportSchema,
	imageBuildWorkflowPath,
	workloadSpecSchema,
	FORGE_LABELS,
	type ComposeImportPreview,
	type GithubImportDetectInput,
	type GithubImportDetection,
	type GithubImportInput,
	type GithubImportResult,
	type GitRepositoryView,
	type Principal,
} from '@yoal/contracts';
import { inspectCompose } from './compose.ts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { CoreError, ValidationError } from './errors.ts';
import type { GitRepositoryRef } from './forges/router.ts';
import { imageBuildsAvailable, imageRepositoryFor, saveImageBuild } from './image-builds.ts';

const WORKFLOW_DIR = '.yoal/workflows';
/** Directories never offered as a root directory. */
const HIDDEN_DIRECTORIES = new Set(['node_modules', '.git', '.github', '.yoal', '.vscode', '.idea']);
/** Manifests detection reads are small; anything larger is skipped rather than fetched whole. */
const MAX_DETECT_TEXT = 256 * 1024;

/**
 * Deploy from Git (docs/GITHUB.md §9, D172; docs/FORGES.md §7, D177): read a repository through
 * the org's GitHub App or a GitLab/Gitea/Forgejo connection, guess how to build it, then create the
 * project, its git source, the first build and, when the repository has workflows, its pipeline
 * repository in one step. Everything after that is the existing machinery: pushes arrive on the
 * App's webhook (D165) or the hook Yoal creates on the forge (D174), Builders clone with a
 * narrowed token (D164, D175), and each build reports a commit status and a deployment.
 */
export class GithubImportService {
	constructor(private readonly ctx: CoreContext) {}

	private async requireRepository(orgId: string, ref: GitRepositoryRef): Promise<GitRepositoryView> {
		const repo = await this.ctx.git.repository(orgId, ref);
		if (!repo)
			throw ref.connectionId
				? new CoreError(
						'forge_repository_missing',
						`${this.ctx.git.label(orgId, ref)} cannot reach ${ref.fullName} with its token. Check the repository name and the token's access in Settings → GitHub & Git → GitLab & others.`,
						409,
					)
				: new CoreError(
						'github_installation_missing',
						`Yoal's GitHub App cannot reach ${ref.fullName} for this organisation. Install it on ${ref.fullName.split('/')[0]}, or grant it the repository, in Settings → GitHub & Git.`,
						409,
					);
		if (repo.archived) throw new ValidationError(`${repo.fullName} is archived on ${FORGE_LABELS[repo.provider]}, so it cannot be built on push.`);
		return repo;
	}

	/** Look at a repository (and a root directory in it) and suggest how to build it. */
	async detect(principal: Principal, input: GithubImportDetectInput): Promise<GithubImportDetection> {
		this.ctx.iam.require(principal, 'project:create', { type: 'org' });
		const parsed = githubImportDetectSchema.parse(input);
		const ref: GitRepositoryRef = { connectionId: parsed.connectionId ?? null, fullName: parsed.repository };
		const repo = await this.requireRepository(principal.orgId, ref);
		const at: GitRepositoryRef = { connectionId: ref.connectionId, fullName: repo.fullName };
		const branch = parsed.branch ?? repo.defaultBranch;
		const rootDir = normalizeDir(parsed.rootDir);
		const listing = await this.ctx.git.readPath(principal.orgId, at, rootDir, branch);
		if (!listing || listing.kind !== 'dir')
			throw new ValidationError(
				rootDir === '.' ? `${repo.fullName} has no branch "${branch}", or it is empty.` : `There is no directory "${rootDir}" on ${branch}.`,
			);
		const names = listing.entries.map((entry) => entry.name);
		const fileNames = new Set(listing.entries.filter((entry) => entry.type === 'file').map((entry) => entry.name));
		const readText = async (name: string): Promise<string | null> => {
			if (!fileNames.has(name)) return null;
			const file = await this.ctx.git.readPath(principal.orgId, at, joinDir(rootDir, name), branch).catch(() => null);
			return file?.kind === 'file' && typeof file.text === 'string' && file.text.length <= MAX_DETECT_TEXT ? file.text : null;
		};
		let packageJson: unknown = null;
		const packageText = await readText('package.json');
		if (packageText) {
			try {
				packageJson = JSON.parse(packageText);
			} catch {
				// A broken package.json still gets a preset from the file names.
			}
		}
		const texts: Record<string, string> = {};
		await Promise.all(
			DETECT_TEXT_FILES.map(async (name) => {
				const text = await readText(name);
				if (text !== null) texts[name] = text;
			}),
		);
		const compose = await this.composePreview(rootDir, composeFileIn([...fileNames]), readText);
		const composeOn = featureEnabled(this.ctx.config, 'COMPOSE');
		const imageBuilds = imageBuildsAvailable(this.ctx);
		const { preset, ...detection } = detectBuild({
			files: names,
			packageJson,
			texts,
			compose: compose && composeOn ? { path: compose.path, usesBuild: compose.usesBuild } : null,
			imageBuilds: imageBuilds.available,
		});
		const workflows = await this.workflows(principal.orgId, at, branch);
		const packageName = (packageJson as { name?: unknown } | null)?.name;
		return {
			repository: {
				provider: repo.provider,
				connectionId: repo.connectionId,
				fullName: repo.fullName,
				cloneUrl: repo.cloneUrl,
				htmlUrl: repo.htmlUrl,
				defaultBranch: repo.defaultBranch,
				private: repo.private,
			},
			branch,
			rootDir,
			preset,
			detection,
			directories: listing.entries
				.filter((entry) => entry.type === 'dir' && !HIDDEN_DIRECTORIES.has(entry.name))
				.map((entry) => entry.name)
				.sort((a, b) => a.localeCompare(b)),
			workflows,
			hasDockerfile: detection.dockerfile !== null,
			compose: compose
				? {
						path: compose.path,
						services: compose.services,
						warnings: compose.warnings,
						unsupported: compose.unsupported,
						error: composeOn ? compose.error : 'Compose stacks are not enabled on this platform (YOAL_FEATURE_COMPOSE).',
					}
				: null,
			imageBuilds,
			suggestedName:
				typeof packageName === 'string' && packageName.trim() && rootDir !== '.'
					? (packageName.split('/').pop() ?? repo.name)
					: repo.name,
		};
	}

	/** Parse the compose file at the root directory, if any (D391). Never throws. */
	private async composePreview(
		rootDir: string,
		name: string | null,
		readText: (name: string) => Promise<string | null>,
	): Promise<(ComposeImportPreview & { usesBuild: boolean }) | null> {
		if (!name) return null;
		const path = joinDir(rootDir, name);
		const text = await readText(name);
		if (text === null)
			return { path, services: [], warnings: [], unsupported: [], error: `${path} could not be read (it may be larger than 256 KB).`, usesBuild: false };
		const inspection = inspectCompose(text);
		return { path, services: inspection.services, warnings: inspection.warnings, unsupported: inspection.unsupported, error: inspection.error, usesBuild: inspection.usesBuild };
	}

	private async workflows(orgId: string, at: GitRepositoryRef, ref: string): Promise<string[]> {
		try {
			const listing = await this.ctx.git.readPath(orgId, at, WORKFLOW_DIR, ref);
			return listing?.kind === 'dir'
				? listing.entries
						.filter((entry) => entry.type === 'file' && /\.ya?ml$/i.test(entry.name))
						.map((entry) => entry.name)
						.sort((a, b) => a.localeCompare(b))
				: [];
		} catch {
			return [];
		}
	}

	/**
	 * Create the project and start its first deploy, plus a pipeline repository when asked and the
	 * repository has workflows. Static, process and function imports get a git source and a first
	 * build; a container import builds its Dockerfile in a pipeline job (D392); a compose import
	 * deploys the file once (D391). Everything that can be refused is checked before the project
	 * exists; later steps that fail are `warnings`.
	 */
	async importRepository(principal: Principal, input: GithubImportInput): Promise<GithubImportResult> {
		this.ctx.iam.require(principal, 'project:create', { type: 'org' });
		this.ctx.iam.require(principal, 'build:create', { type: 'org' });
		const parsed = githubImportSchema.parse(input);
		const ref: GitRepositoryRef = { connectionId: parsed.connectionId ?? null, fullName: parsed.repository };
		const repo = await this.requireRepository(principal.orgId, ref);
		const at: GitRepositoryRef = { connectionId: ref.connectionId, fullName: repo.fullName };
		const branch = parsed.branch ?? repo.defaultBranch;
		const rootDir = normalizeDir(parsed.rootDir);
		const runtime = parsed.runtime;

		// --- checks that refuse before anything exists
		let composeText: string | null = null;
		if (runtime === 'compose') composeText = await this.requireComposeFile(principal.orgId, at, branch, joinDir(rootDir, parsed.composeFile!));
		if (runtime === 'container') {
			const available = imageBuildsAvailable(this.ctx);
			if (!available.available) throw new ValidationError(available.reason ?? 'This install cannot build images.');
			const file = await this.ctx.git.readPath(principal.orgId, at, joinDir(rootDir, parsed.dockerfile), branch).catch(() => null);
			if (!file || file.kind !== 'file')
				throw new ValidationError(`There is no ${joinDir(rootDir, parsed.dockerfile)} on ${branch}.`);
		}
		if (runtime === 'function' && !featureEnabled(this.ctx.config, 'FUNCTIONS'))
			throw new ValidationError('Functions are not enabled on this platform (YOAL_FEATURE_FUNCTIONS).');
		const spec =
			runtime === 'process'
				? workloadSpecSchema.parse({
						runtime: 'process',
						...(parsed.command ? { command: parsed.command } : parsed.engine === 'node' ? {} : { command: ['bun', 'run', 'start'] }),
						...(parsed.engine ? { engine: parsed.engine } : {}),
						...(parsed.port ? { port: parsed.port } : {}),
						...(parsed.socketActivation === false ? { socketActivation: false } : {}),
						...(parsed.env ? { env: parsed.env } : {}),
					})
				: null;
		const workflows = parsed.pipelines || runtime === 'container' ? await this.workflows(principal.orgId, at, branch) : [];

		const view = await this.ctx.projects.create(principal, {
			name: parsed.name ?? repo.name,
			...(parsed.slug ? { slug: parsed.slug } : {}),
			runtime,
			placement: runtime === 'static' ? 'edge' : 'auto',
			productionAccess: parsed.productionAccess,
			previewAccess: parsed.previewAccess,
		});
		const project = this.ctx.projects.requireRow(principal, view.slug);
		const warnings: string[] = [];
		if (spec) this.ctx.workloads.setSpec(principal, project, spec);

		let build: GithubImportResult['build'] = null;
		let deployment: GithubImportResult['deployment'] = null;
		let imageBuild: GithubImportResult['imageBuild'] = null;
		let pipelineRepository: string | null = null;

		if (runtime === 'static' || runtime === 'process' || runtime === 'function') {
			this.ctx.builds.upsertGitSource(principal, project, {
				repoUrl: repo.cloneUrl,
				branch,
				rootDir,
				buildCommand: parsed.buildCommand!.trim(),
				outputDir: normalizeDir(parsed.outputDir),
				enabled: true,
			});
			try {
				build = { id: this.ctx.builds.enqueue(principal, project, { ref: branch, promote: true, message: `Imported ${repo.fullName}` }).id };
			} catch (error) {
				warnings.push(`The first build was not queued: ${(error as Error).message}`);
			}
		} else if (runtime === 'compose') {
			try {
				deployment = {
					id: (await this.ctx.deployments.deployCompose(principal, project, { document: composeText!, promote: true, message: `Imported ${repo.fullName}` })).id,
				};
			} catch (error) {
				warnings.push(`The stack was not deployed: ${(error as Error).message}`);
			}
			warnings.push(`Pushes do not redeploy a compose project yet; deploy changes with yoal deploy --compose ${joinDir(rootDir, parsed.composeFile!)}.`);
		} else {
			try {
				const repository = imageRepositoryFor(this.ctx, project);
				this.ctx.workloads.setSpec(principal, project, {
					runtime: 'container',
					image: `${this.ctx.registry.host()}/${repository}:latest`,
					...(parsed.port ? { port: parsed.port } : {}),
					...(parsed.env ? { env: parsed.env } : {}),
				});
				pipelineRepository = this.ensurePipelineRepository(principal, repo);
				const link = this.ctx.pipelines.linkProject(principal, pipelineRepository, project.slug, { environment: null });
				const repositoryId = this.ctx.pipelines.requireRepository(principal, pipelineRepository).id;
				saveImageBuild(this.ctx, repositoryId, project.id, { branch, rootDir, dockerfile: parsed.dockerfile, repository, project: link.projectSlug });
				const trigger = this.ctx.pipelines.dispatch(principal, pipelineRepository, {
					workflow: imageBuildWorkflowPath(project.slug),
					ref: branch,
					inputs: {},
				});
				imageBuild = { repository: pipelineRepository, trigger: trigger.id };
			} catch (error) {
				warnings.push(`The image build was not set up: ${(error as Error).message}`);
			}
		}

		if (workflows.length > 0 && parsed.pipelines && !pipelineRepository) {
			try {
				pipelineRepository = this.ensurePipelineRepository(principal, repo);
			} catch (error) {
				warnings.push(`Pipelines were not set up: ${(error as Error).message}`);
			}
		}

		this.ctx.audit.record({
			principal,
			action: repo.provider === 'github' ? 'github.import' : 'git.import',
			resource: 'project',
			resourceId: project.id,
			args: { provider: repo.provider, connectionId: repo.connectionId, repository: repo.fullName, branch, runtime, framework: parsed.framework ?? null, pipelineRepository },
			result: 'ok',
		});
		return { project: { id: project.id, slug: project.slug, name: project.name }, build, deployment, imageBuild, pipelineRepository, warnings };
	}

	/** Read a compose file for an import and refuse it, listing every unsupported key, before the project exists. */
	private async requireComposeFile(orgId: string, at: GitRepositoryRef, branch: string, path: string): Promise<string> {
		if (!featureEnabled(this.ctx.config, 'COMPOSE')) throw new ValidationError('Compose stacks are not enabled on this platform (YOAL_FEATURE_COMPOSE).');
		const file = await this.ctx.git.readPath(orgId, at, path, branch).catch(() => null);
		if (!file || file.kind !== 'file' || typeof file.text !== 'string')
			throw new ValidationError(`There is no ${path} on ${branch}.`);
		const inspection = inspectCompose(file.text);
		if (inspection.unsupported.length)
			throw new ValidationError(
				`${path} uses ${inspection.unsupported.length === 1 ? 'a feature' : `${inspection.unsupported.length} features`} Yoal does not support:\n${inspection.unsupported
					.map((entry) => `${entry.path}: ${entry.reason}`)
					.join('\n')}`,
			);
		if (inspection.error) throw new ValidationError(`${path}: ${inspection.error}`);
		return file.text;
	}

	/** The org's pipeline repository for a git repository, created when there is none. */
	private ensurePipelineRepository(principal: Principal, repo: GitRepositoryView): string {
		const identity = this.ctx.git.identity(principal.orgId, repo.cloneUrl);
		const existing = this.ctx.pipelines
			.listRepositories(principal)
			.find((row) => identity !== null && this.ctx.git.identity(principal.orgId, row.cloneUrl) === identity);
		if (existing) return existing.name;
		return this.ctx.pipelines.createRepository(principal, {
			name: this.ctx.pipelines.freeRepositoryName(principal.orgId, repo.fullName),
			cloneUrl: repo.cloneUrl,
			provider: repo.provider,
			defaultBranch: repo.defaultBranch,
		}).name;
	}
}

function normalizeDir(value: string): string {
	const trimmed = value.trim().replace(/^\.\/+/, '').replace(/\/+$/, '');
	return trimmed === '' ? '.' : trimmed;
}

function joinDir(dir: string, name: string): string {
	return dir === '.' ? name : `${dir}/${name}`;
}
