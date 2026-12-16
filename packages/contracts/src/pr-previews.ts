import * as z from 'zod';
import { PROCESS_MAX_IDLE_STOP_SECONDS } from './workload.ts';
import { globMatch } from './pipeline-workflow.ts';

/**
 * Pull request preview environments (docs/GITHUB.md §8, docs/FORGES.md §8, D400–D409).
 *
 * A project with a git source can turn on "Preview pull requests". Each open pull request (GitHub),
 * merge request (GitLab) or pull request (Gitea, Forgejo) then gets its own preview, built from the
 * head commit and updated on every push:
 *
 * - a static site deploys into the named environment `pr-<n>` of the same project
 *   (`<slug>--pr-<n>.<content domain>`);
 * - a process or container app deploys into a preview app, a hidden project `<slug>-pr-<n>` with
 *   the parent's workload spec, one replica and idle stop for process apps (D121), because v2 runs
 *   one workload per project and a preview must never replace the running app (D401);
 * - with branch databases on, a trusted preview app gets a copy of each attached database restored
 *   from its latest backup or PITR window (D405).
 *
 * Closing or merging the pull request tears the preview down: deployments, environment, preview
 * app, branch databases and its routes.
 */

export const previewSettingsSchema = z.object({
	/** "Preview pull requests". Off by default. */
	enabled: z.boolean().default(false),
	/**
	 * Optional path globs (the pipeline `paths` syntax). A pull request whose changed files match
	 * none of them skips the build and keeps any preview it already has. Empty means every change.
	 */
	watchPaths: z.array(z.string().trim().min(1).max(256)).max(50).default([]),
	/** Build pull requests opened by bots (Dependabot, Renovate, `[bot]` accounts). */
	allowBots: z.boolean().default(false),
	/**
	 * Build pull requests from forks. They are untrusted (docs/PIPELINES.md W10): no project
	 * variables or secrets, and never a branch database.
	 */
	allowForks: z.boolean().default(false),
	/** Give trusted preview apps a branch of each attached database (D405). */
	branchDatabases: z.boolean().default(false),
	/** Branch databases this project may hold at once across its previews. */
	maxBranchDatabases: z.number().int().min(1).max(20).default(3),
	/** Idle stop for process-app previews (D121); 0 keeps them running. */
	idleStopSeconds: z.number().int().min(0).max(PROCESS_MAX_IDLE_STOP_SECONDS).default(900),
});
export type PreviewSettings = z.infer<typeof previewSettingsSchema>;

/** A partial update: every field optional and without defaults, so omitted fields keep their value. */
export const previewSettingsUpdateSchema = z.object({
	enabled: z.boolean().optional(),
	watchPaths: z.array(z.string().trim().min(1).max(256)).max(50).optional(),
	allowBots: z.boolean().optional(),
	allowForks: z.boolean().optional(),
	branchDatabases: z.boolean().optional(),
	maxBranchDatabases: z.number().int().min(1).max(20).optional(),
	idleStopSeconds: z.number().int().min(0).max(PROCESS_MAX_IDLE_STOP_SECONDS).optional(),
});
export type PreviewSettingsUpdate = z.input<typeof previewSettingsUpdateSchema>;

export interface PreviewSettingsView extends PreviewSettings {
	projectSlug: string;
	/** What a preview of this project becomes: an environment, a preview app, or nothing. */
	strategy: PreviewStrategy;
	/** Why previews cannot run for this project, when `strategy` is `unsupported`. */
	unsupportedReason: string | null;
	/** The project has a git source; previews need one. */
	hasGitSource: boolean;
	updatedAt: string | null;
}

export const previewStrategies = ['environment', 'app', 'unsupported'] as const;
export type PreviewStrategy = (typeof previewStrategies)[number];

export const pullRequestPreviewStates = ['queued', 'building', 'ready', 'failed', 'skipped', 'refused', 'closed'] as const;
export type PullRequestPreviewState = (typeof pullRequestPreviewStates)[number];

export const previewProviders = ['github', 'gitlab', 'gitea', 'forgejo'] as const;
export type PreviewProvider = (typeof previewProviders)[number];

export interface PullRequestPreviewView {
	id: string;
	projectSlug: string;
	provider: PreviewProvider;
	/** Pull request number, or a GitLab merge request's iid. */
	number: number;
	title: string | null;
	/** The pull request on the forge, when the event carried it. */
	pullRequestUrl: string | null;
	headRef: string | null;
	baseRef: string | null;
	headSha: string;
	author: string | null;
	/** Same repository (not a fork): may use project variables and branch databases. */
	trusted: boolean;
	state: PullRequestPreviewState;
	message: string | null;
	strategy: PreviewStrategy;
	/** Where the preview serves, once a build has deployed. */
	previewUrl: string | null;
	/** `pr-<n>` for a static site. */
	environmentSlug: string | null;
	/** The hidden preview app's slug for a process or container app. */
	previewProjectSlug: string | null;
	/** Branch database names. */
	databases: string[];
	buildId: string | null;
	deploymentId: string | null;
	createdAt: string;
	updatedAt: string;
	closedAt: string | null;
}

/** `pr-<n>`: the environment slug for a static preview. */
export function previewEnvironmentSlug(number: number): string {
	return `pr-${number}`;
}

/** `<slug>-pr-<n>`: the GitHub/GitLab deployment environment and the preview app's slug. */
export function previewName(projectSlug: string, number: number): string {
	return `${projectSlug}-pr-${number}`;
}

/** Bots by account type or the usual names; used for the "Build bot pull requests" opt-in. */
export function isBotAuthor(login: string | null, type?: string | null): boolean {
	if (type && type.toLowerCase() === 'bot') return true;
	if (!login) return false;
	return /\[bot\]$/i.test(login) || /^(dependabot|renovate|renovate-bot|greenkeeper|snyk-bot|github-actions)$/i.test(login) || /^(project|group)_\d+_bot(_[0-9a-f]+)?$/i.test(login);
}

/**
 * Whether a pull request touches a watched path. Patterns use the pipeline `paths` syntax with `!`
 * negations evaluated in order. No patterns, or an unknown file list (null), always builds: a
 * filter must never wrongly skip a preview.
 */
export function previewPathsMatch(patterns: string[], files: string[] | null): boolean {
	if (patterns.length === 0 || files === null) return true;
	return files.some((file) => {
		let matched = false;
		for (const pattern of patterns) {
			if (pattern.startsWith('!')) {
				if (matched && globMatch(pattern.slice(1), file)) matched = false;
			} else if (!matched && globMatch(pattern, file)) matched = true;
		}
		return matched;
	});
}
