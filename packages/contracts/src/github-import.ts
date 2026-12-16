import * as z from 'zod';
import { accessModes } from './model.ts';
import { gitFullNameSchema, type GitProviderKind } from './forges.ts';

/**
 * Deploy from GitHub (docs/GITHUB.md §9, D172).
 *
 * Pick a repository the org's GitHub App can reach, let Yoal guess how to build it, adjust, and
 * deploy: one step creates the project, its git source and the first build, and (when the
 * repository has `.yoal/workflows`) a pipeline repository. Pushes then build through the App's
 * webhook; there is nothing to set up on GitHub.
 */

import {
	COMPOSE_FILE_NAMES,
	frameworkIds,
	importRuntimes,
	type BuildDetection,
	type FrameworkPreset,
} from './build-detect.ts';

export * from './build-detect.ts';

/** `owner/name` as GitHub spells it. */
export const githubFullNameSchema = z
	.string()
	.min(3)
	.max(201)
	.regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Use owner/name');

const relativeDir = (label: string) =>
	z
		.string()
		.max(512)
		.refine((value) => !value.startsWith('/') && !value.split('/').includes('..'), `${label} must stay inside the repository`);

export const githubImportDetectSchema = z.object({
	/** `owner/name` on GitHub; with `connectionId`, the full name on that forge (may be nested). */
	repository: gitFullNameSchema,
	/** A forge connection (docs/FORGES.md); absent reads the repository through the GitHub App. */
	connectionId: z.string().min(1).max(64).optional(),
	/** Branch to read; the repository's default branch when absent. */
	branch: z.string().min(1).max(255).optional(),
	rootDir: relativeDir('rootDir').default('.'),
});
export type GithubImportDetectInput = z.input<typeof githubImportDetectSchema>;

/** What a compose import would deploy (D391): the file, its services and what Yoal cannot run. */
export interface ComposeImportPreview {
	/** Relative to the repository root. */
	path: string;
	services: string[];
	warnings: Array<{ path: string; message: string }>;
	/** Each entry refuses the deploy; listed so the person sees every one before importing. */
	unsupported: Array<{ path: string; reason: string }>;
	/** The file could not be read or parsed at all. */
	error: string | null;
}

export interface GithubImportDetection {
	repository: {
		provider?: GitProviderKind;
		connectionId?: string | null;
		fullName: string;
		cloneUrl: string;
		htmlUrl: string;
		defaultBranch: string;
		private: boolean;
	};
	branch: string;
	rootDir: string;
	/** What Yoal would use; every field can be changed before deploying. */
	preset: FrameworkPreset;
	/** How the preset was chosen (D390). `matched: false` means "pick one", not a guess. */
	detection?: Omit<BuildDetection, 'preset'>;
	/** Directories at the root directory, for choosing a monorepo package. */
	directories: string[];
	/** `.yoal/workflows/*.yml` at the repository root (pipelines run them on push). */
	workflows: string[];
	hasDockerfile: boolean;
	/** The compose file at the root directory, parsed (D391). */
	compose?: ComposeImportPreview | null;
	/** Whether the Dockerfile preset can run here (D392): the registry is on and runners exist. */
	imageBuilds?: { available: boolean; reason: string | null };
	/** A project name suggestion (the package name or the repository name). */
	suggestedName: string;
}

const relativeFile = (label: string) =>
	z
		.string()
		.trim()
		.min(1)
		.max(512)
		.refine(
			(value) => !value.startsWith('/') && !value.split('/').some((part) => part === '..' || part === ''),
			`${label} must be a file inside the repository`,
		);

export const githubImportSchema = z
	.object({
		repository: gitFullNameSchema,
		/** A forge connection (docs/FORGES.md); absent imports through the GitHub App. */
		connectionId: z.string().min(1).max(64).optional(),
		branch: z.string().min(1).max(255).optional(),
		name: z.string().min(1).max(120).optional(),
		slug: z
			.string()
			.regex(/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/, 'Use 3–40 lowercase letters, digits and single hyphens')
			.optional(),
		framework: z.enum(frameworkIds).optional(),
		/** `container` builds the Dockerfile (D392), `compose` deploys the compose file (D391), `function` bundles a Worker (D393). */
		runtime: z.enum(importRuntimes).default('static'),
		rootDir: relativeDir('rootDir').default('.'),
		/** Static, process and function imports; ignored for container and compose. */
		buildCommand: z.string().max(2048).optional(),
		outputDir: relativeDir('outputDir').min(1).default('dist'),
		/** Container imports: the Dockerfile, relative to the root directory (the build context). */
		dockerfile: relativeFile('dockerfile').default('Dockerfile'),
		/** Compose imports: the compose file, relative to the root directory. */
		composeFile: relativeFile('composeFile').optional(),
		/** Process apps: argv run inside the release. Absent runs the package.json `start` script. */
		command: z.array(z.string().min(1).max(1024)).min(1).max(64).optional(),
		engine: z.enum(['bun', 'node']).optional(),
		port: z.number().int().min(1).max(65535).optional(),
		/** Process apps: false when the server listens on `PORT` (Go, Rust) instead of fd 3. */
		socketActivation: z.boolean().optional(),
		/** Plain environment variables for process apps and containers. */
		env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(16_384)).optional(),
		productionAccess: z.enum(accessModes).default('public'),
		previewAccess: z.enum(accessModes).default('platform'),
		/** Also add the repository to Pipelines when it has `.yoal/workflows`. */
		pipelines: z.boolean().default(true),
	})
	.refine((value) => value.runtime === 'container' || value.runtime === 'compose' || Boolean(value.buildCommand?.trim()), {
		message: 'A build command is required',
		path: ['buildCommand'],
	})
	.refine((value) => value.runtime === 'process' || (!value.command && value.socketActivation === undefined), {
		message: 'A start command only applies to process apps',
		path: ['command'],
	})
	.refine((value) => value.runtime === 'process' || value.runtime === 'container' || !value.env, {
		message: 'Variables only apply to process apps and containers',
		path: ['env'],
	})
	.refine((value) => value.runtime !== 'compose' || Boolean(value.composeFile), {
		message: 'Choose the compose file to deploy',
		path: ['composeFile'],
	})
	.refine((value) => value.productionAccess !== 'password' && value.previewAccess !== 'password' && value.productionAccess !== 'access' && value.previewAccess !== 'access', {
		message: 'Set password and Yoal Access protection from the project after importing',
		path: ['productionAccess'],
	});
export type GithubImportInput = z.input<typeof githubImportSchema>;

/** Compose files in a directory listing, in Docker Compose's preference order. */
export function composeFileIn(names: string[]): string | null {
	const lower = new Map(names.map((name) => [name.toLowerCase(), name]));
	for (const candidate of COMPOSE_FILE_NAMES) {
		const found = lower.get(candidate);
		if (found) return found;
	}
	return null;
}

export interface GithubImportResult {
	project: { id: string; slug: string; name: string };
	/** Container imports: the pipeline run building the first image (D392). */
	imageBuild?: { repository: string; trigger: string } | null;
	/** Compose imports: the first deployment of the stack (D391). */
	deployment?: { id: string } | null;
	/** The first build, queued on the chosen branch and promoted when it succeeds. */
	build: { id: string } | null;
	/** The pipeline repository created alongside, when the repository has workflows. */
	pipelineRepository: string | null;
	/** Steps that did not happen (the project exists either way), e.g. a build quota refusal. */
	warnings: string[];
}

/** Org setting: add App-covered repositories with `.yoal/workflows` to Pipelines on push (D172). */
export interface PipelineAutoSetupView {
	enabled: boolean;
	/** Repositories removed from Pipelines, which are not added back: `owner/name` on GitHub, `host/full name` on other forges. */
	ignored: string[];
}

export const pipelineAutoSetupSchema = z.object({
	enabled: z.boolean().optional(),
	/** Forget an ignored repository so its next push adds it again. */
	unignore: z.string().trim().min(3).max(600).optional(),
});
export type PipelineAutoSetupInput = z.infer<typeof pipelineAutoSetupSchema>;
