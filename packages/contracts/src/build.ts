import * as z from 'zod';
import type { GitProviderLink } from './forges.ts';

/**
 * Git builds (D2, D3). The control plane never builds: it queues a job and a Builder on the
 * homelab claims it with the build node's token. The Builder uploads the resulting artifact
 * through the same presigned/object-store path as a CLI deploy, so downstream stays identical.
 */

export const buildStatuses = ['queued', 'building', 'succeeded', 'failed', 'cancelled'] as const;
export type BuildStatus = (typeof buildStatuses)[number];

/**
 * Trust level for git-build dependency cache isolation (D504).
 * `'trusted'` builds target the project's configured branch; `'untrusted'` builds (fork PRs,
 * pull-request refs, non-default branches) never share or write to the trusted cache.
 */
export const buildTrustLevels = ['trusted', 'untrusted'] as const;
export type BuildTrust = (typeof buildTrustLevels)[number];

const UNTRUSTED_REF = /^(?:refs\/(?:pull|merge-requests|for)\/|(?:pull|pr)\/)/i;

/**
 * Classify a git build's cache trust level from its target ref and the project's configured
 * default branch. Fails closed to `'untrusted'` for PR/MR refs, non-default branches, SHAs,
 * tags or missing inputs.
 */
export function classifyBuildTrust(ref: string, defaultBranch: string): BuildTrust {
	const trimmedRef = ref.trim();
	const trimmedDefault = defaultBranch.trim();
	if (!trimmedRef || !trimmedDefault) return 'untrusted';
	const normRef = trimmedRef.replace(/^refs\/heads\//, '');
	const normDefault = trimmedDefault.replace(/^refs\/heads\//, '');
	if (UNTRUSTED_REF.test(trimmedRef) || UNTRUSTED_REF.test(normRef)) return 'untrusted';
	return normRef === normDefault ? 'trusted' : 'untrusted';
}

const repoUrl = z
	.string()
	.min(4)
	.max(512)
	.refine(
		(value) => /^(https:\/\/|ssh:\/\/|git@|git:\/\/)/.test(value),
		'Repository must be an https, ssh or git URL',
	);

/** Per-project git configuration. The webhook secret is write-only (hashed at rest). */
export const gitSourceSchema = z.object({
	repoUrl,
	branch: z.string().min(1).max(255).default('main'),
	/** Directory containing the site/app, relative to the repository root. */
	rootDir: z
		.string()
		.max(512)
		.default('.')
		.refine((value) => !value.startsWith('/') && !value.split('/').includes('..'), 'rootDir must stay inside the repo'),
	/** Shell command run by the Builder (inside the worktree). */
	buildCommand: z.string().min(1).max(2048).default('bun install && bun run build'),
	/** Directory (relative to rootDir) whose contents become the artifact. */
	outputDir: z
		.string()
		.min(1)
		.max(512)
		.default('dist')
		.refine((value) => !value.startsWith('/') && !value.split('/').includes('..'), 'outputDir must stay inside the repo'),
	/** Webhook secret for hand-made webhooks: GitHub/Gitea/Forgejo HMAC signatures, or GitLab's `X-Gitlab-Token`. */
	webhookSecret: z.string().min(16).max(256).optional(),
	enabled: z.boolean().default(true),
});
export type GitSourceInput = z.infer<typeof gitSourceSchema>;

export interface GitSourceView {
	id: string;
	projectId: string;
	projectSlug: string;
	repoUrl: string;
	branch: string;
	rootDir: string;
	buildCommand: string;
	outputDir: string;
	enabled: boolean;
	hasWebhookSecret: boolean;
	/**
	 * The org's GitHub App installation that covers this repository (docs/GITHUB.md): events arrive
	 * without the project webhook, private clones and commit statuses work. Null otherwise.
	 */
	githubAppInstallationId?: number | null;
	/** Which provider serves the repository and whether its events arrive without the project webhook (docs/FORGES.md). */
	gitProvider?: GitProviderLink | null;
	/** Monotonic build-cache epoch; incremented when the project's dependency cache is cleared (D504). */
	cacheEpoch?: number;
	/** ISO timestamp of the last build-cache clear, or null if never cleared. */
	cacheClearedAt?: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface BuildCacheClearResult {
	projectId: string;
	projectSlug: string;
	cacheEpoch: number;
	clearedAt: string;
}

export const buildCreateSchema = z.object({
	/** Branch, tag or commit. Omitted means the git source's configured branch. */
	ref: z.string().min(1).max(255).optional(),
	message: z.string().max(500).optional(),
	/** Promote the resulting deployment to production when the build succeeds. */
	promote: z.boolean().default(true),
});
export type BuildCreate = z.infer<typeof buildCreateSchema>;

export interface BuildView {
	id: string;
	projectId: string;
	projectSlug: string;
	status: BuildStatus;
	ref: string;
	commitSha: string | null;
	commitMessage: string | null;
	releaseSha256: string | null;
	deploymentId: string | null;
	error: string | null;
	/** Tail of the build log; the full log is available from `/builds/:id` on request. */
	logTail: string | null;
	createdAt: string;
	startedAt: string | null;
	finishedAt: string | null;
}

export const buildLogChunkSchema = z.object({
	stream: z.enum(['stdout', 'stderr']).default('stdout'),
	lines: z.array(z.string().max(16_384)).max(500),
});
export type BuildLogChunk = z.infer<typeof buildLogChunkSchema>;

/** Builder -> control plane report for a claimed job. */
export const buildReportSchema = z.object({
	status: z.enum(buildStatuses),
	commitSha: z.string().max(64).optional(),
	commitMessage: z.string().max(2000).optional(),
	error: z.string().max(4000).optional(),
	/** Presigned upload URL the Builder should use, returned when it claims a job. */
});
export type BuildReport = z.infer<typeof buildReportSchema>;

export interface BuildJob {
	buildId: string;
	/** Owning project id; keys the isolated per-project dependency cache on the Builder (D504). */
	projectId?: string;
	repoUrl: string;
	ref: string;
	commitSha: string | null;
	rootDir: string;
	buildCommand: string;
	outputDir: string;
	/** Presigned PUT for `builds/<id>.zip`; the Builder uploads, then reports success. */
	uploadUrl: string;
	/**
	 * A clone credential for a private repository (D164, D175): sent only to `host` (github.com when
	 * absent, which is all Builders older than D175 know) as HTTP basic auth for this clone alone.
	 */
	auth?: { username: string; password: string; host?: string } | null;
	/**
	 * Cache trust tier (D504). `'trusted'` for the project's configured branch; `'untrusted'` for
	 * fork PRs and non-default refs. Builders fail closed to `'untrusted'` when absent.
	 */
	trust?: BuildTrust;
	/**
	 * Monotonic cache generation for this project. When incremented by `clearCache`, Builders
	 * discard cached directories from earlier epochs before running the build.
	 */
	cacheEpoch?: number;
	/**
	 * Build variables the Builder passes into the sandbox when it knows them (D393): today only
	 * `YOAL_PROJECT_SECRETS`, the project's secret names a function bundle binds. Never values.
	 */
	env?: Record<string, string>;
}
