import * as z from 'zod';
import {
	deployFilesSchema,
	deploySiteSchema,
	type BuildView,
	limits,
} from '@yoal/contracts';
import { core } from '../core';
import { requires, run, type McpToolContext } from './registry';

/** Deploying, deployments and builds. */
export function registerDeploymentTools({ tool, principal }: McpToolContext): void {
	// --- deploying ----------------------------------------------------------
	tool(
		'deploy_site',
		{
			title: 'Deploy a site',
			description:
				'One-shot deploy: creates the project if missing, then deploys inline files (≤5 MB) or a finalized upload. Promotes to production by default, ' +
				'which replaces what production serves (and the running app of a process/container project); rollback restores the previous deployment. Pass promote: false to get a preview URL only.',
			inputSchema: deploySiteSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:create', 'deployment:create'),
		},
		async (input) =>
			run(async () => {
				const result = await core.deploy.deploySite(principal, input);
				return {
					...result,
					nextSteps: [
						`Production: ${result.productionUrl}`,
						`Preview: ${result.previewUrl}`,
						...(result.hint ? [result.hint] : []),
					],
				};
			}),
	);

	tool(
		'deploy_files',
		{
			title: 'Deploy files',
			description:
				'Deploy inline files (≤5 MB total) to an existing project. Every call creates a new deployment from exactly these files (nothing is merged with the previous one). ' +
				'When it promotes (the default), production switches to it; rollback restores the previous deployment.',
			inputSchema: deployFilesSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('deployment:create'),
		},
		async (input) => run(() => core.deploy.deployFiles(principal, input)),
	);

	tool(
		'create_upload',
		{
			title: 'Create upload',
			description:
				'Create a presigned upload session for large sites. PUT a zip of the site to the returned URL, then call finalize_upload.',
			inputSchema: z.object({
				project: z.string(),
				fileCount: z.number().int().positive().optional(),
				totalBytes: z.number().int().positive().optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, fileCount, totalBytes }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				const session = await core.uploads.create(principal, row, { fileCount, totalBytes });
				return {
					...session,
					instructions: `PUT the zip archive as ${session.method} to the URL with the given headers, then call finalize_upload({ project: "${project}", uploadId: "${session.uploadId}" }).`,
					limits: { artifactBytes: limits.artifactBytes, files: limits.files, fileBytes: limits.fileBytes },
				};
			}),
	);

	tool(
		'finalize_upload',
		{
			title: 'Finalize upload',
			description:
				'Validate an uploaded zip, create the release and deployment, and optionally promote. A promoted deployment replaces what production serves; rollback restores the previous one. An upload is finalized once; a second call is refused.',
			inputSchema: z.object({
				project: z.string(),
				uploadId: z.string(),
				promote: z.boolean().default(true),
				message: z.string().max(500).optional(),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('deployment:create'),
		},
		async ({ project, uploadId, promote, message }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				return core.uploads.finalize(principal, row, uploadId, { promote, message });
			}),
	);

	tool(
		'list_deployments',
		{
			title: 'List deployments',
			description: 'List deployments for a project, newest first, with preview URLs.',
			inputSchema: z.object({ project: z.string(), limit: z.number().int().min(1).max(200).default(20) }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:read'),
		},
		async ({ project, limit }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				return { deployments: core.deployments.list(principal, row, { limit }) };
			}),
	);

	tool(
		'get_deployment',
		{
			title: 'Get deployment',
			description: 'Get one deployment by id or short id.',
			inputSchema: z.object({ project: z.string(), deployment: z.string() }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:read'),
		},
		async ({ project, deployment }) =>
			run(() => core.deployments.get(principal, core.projects.requireRow(principal, project), deployment)),
	);

	tool(
		'promote_deployment',
		{
			title: 'Promote deployment',
			description:
				'Point an environment (production by default) at an existing deployment. Instant; no rebuild. Production also re-points a process/container workload, which restarts on that release; other environments only move their pointer. Undo with rollback or another promote.',
			inputSchema: z.object({
				project: z.string(),
				deployment: z.string(),
				environment: z.string().optional().describe('Environment slug; defaults to production'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:promote'),
		},
		async ({ project, deployment, environment }) =>
			run(() =>
				core.deployments.promote(
					principal,
					core.projects.requireRow(principal, project),
					deployment,
					environment,
				),
			),
	);

	tool(
		'rollback',
		{
			title: 'Roll back an environment',
			description:
				'Point an environment (production by default) at its previous deployment (code and config together). Instant; a process/container workload restarts on that release. Repeated calls keep walking back; refused when there is no earlier deployment to return to.',
			inputSchema: z.object({
				project: z.string(),
				environment: z.string().optional().describe('Environment slug; defaults to production'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('deployment:rollback'),
		},
		async ({ project, environment }) =>
			run(() => core.deployments.rollback(principal, core.projects.requireRow(principal, project), environment)),
	);

	// --- builds (git-connected projects; a log tail only, never the whole log) ---
	/** Lines `get_build` returns from the end of a build log, and a hard cap on their size. */
	const BUILD_LOG_LINES = 200;
	const BUILD_LOG_CHARS = 32_000;
	const buildLogTail = (log: string | null) => {
		if (!log) return { logTail: null, logTruncated: false };
		const lines = log.replace(/\n$/, '').split('\n');
		let tail = lines.slice(-BUILD_LOG_LINES).join('\n');
		if (tail.length > BUILD_LOG_CHARS) tail = tail.slice(-BUILD_LOG_CHARS);
		return { logTail: tail, logTruncated: tail.length < log.replace(/\n$/, '').length };
	};
	const buildSummary = (view: BuildView): Omit<BuildView, 'logTail'> => {
		const { logTail, ...build } = view;
		void logTail;
		return build;
	};

	tool(
		'list_builds',
		{
			title: 'List builds',
			description:
				'List a git-connected project\'s builds, newest first: status, ref, commit, error, the deployment it produced and timings. ' +
				'No logs here; read one build\'s log tail with get_build.',
			inputSchema: z.object({ project: z.string(), limit: z.number().int().min(1).max(200).default(20) }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('build:read'),
		},
		async ({ project, limit }) =>
			run(() => ({
				builds: core.builds.list(principal, core.projects.requireRow(principal, project), { limit }).map(buildSummary),
			})),
	);

	tool(
		'get_build',
		{
			title: 'Get build',
			description:
				`Get one build with the last ${BUILD_LOG_LINES} lines of its log (\`logTruncated\` says whether earlier output was left out; ` +
				'the dashboard and `yoal` show the whole log). Use it to see why a build failed.',
			inputSchema: z.object({ project: z.string(), build: z.string().describe('Build id (bld_…) from list_builds') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('build:read'),
		},
		async ({ project, build }) =>
			run(() => {
				const view = core.builds.get(principal, core.projects.requireRow(principal, project), build);
				return { ...buildSummary(view), ...buildLogTail(view.logTail) };
			}),
	);

	tool(
		'cancel_build',
		{
			title: 'Cancel build',
			description:
				'Cancel a queued or running build. Nothing is deployed from it; a build that already finished is refused. Push again or ' +
				'use the dashboard to start a new one.',
			inputSchema: z.object({ project: z.string(), build: z.string().describe('Build id (bld_…) from list_builds') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('build:cancel'),
		},
		async ({ project, build }) =>
			run(() => buildSummary(core.builds.cancel(principal, core.projects.requireRow(principal, project), build))),
	);
}
