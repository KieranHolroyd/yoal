import { fail, redirect } from '@sveltejs/kit';
import { githubImportSchema, hasPermission, importRuntimes, repoKey, type ImportRuntime } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { fieldErrorsFrom } from '../../databases/_lib/forms.server.js';
import { failStatus, formString, toFormFailure } from '../../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Deploy from Git (docs/GITHUB.md §9, docs/FORGES.md §7): pick a repository the org's GitHub App
 * or a GitLab/Gitea/Forgejo connection reaches, adjust the detected build settings, deploy. The
 * repository list and detection are fetched by the page (`/api/v1/git/repositories`,
 * `/api/v1/git/detect`); the import is a form action.
 */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const app = core.githubApp.view(principal);
	let githubConnected = false;
	let connections: Array<{ id: string; kind: string; name: string }> = [];
	try {
		githubConnected = core.githubApp
			.installations(principal)
			.some((entry) => entry.orgId === principal.orgId && !entry.suspended);
		connections = core.forges.list(principal).map((entry) => ({ id: entry.id, kind: entry.kind, name: entry.name }));
	} catch {
		// No build:read: the page explains below.
	}
	// Repositories that already deploy a project, so the list can say where they went.
	const imported: Record<string, string> = {};
	for (const project of core.projects.list(principal)) {
		try {
			const source = core.builds.gitSource(
				principal,
				core.projects.requireRow(principal, project.slug)
			);
			const key = source ? repoKey(source.repoUrl) : null;
			if (key) imported[key] ??= project.slug;
		} catch {
			// A project the viewer cannot read builds of is simply not marked.
		}
	}
	const repo = url.searchParams.get('repo');
	const connection = url.searchParams.get('connection');
	return {
		app: {
			configured: app.configured,
			installUrl: app.configured ? core.githubApp.installUrl(principal) : null
		},
		connected: githubConnected || connections.length > 0,
		githubConnected,
		connections,
		canInstall: core.githubApp.canLink(principal),
		canImport:
			hasPermission(principal, 'project:create') && hasPermission(principal, 'build:create'),
		repo: repo && /^[A-Za-z0-9_.~-]+(?:\/[A-Za-z0-9_.~-]+)+$/.test(repo) && repo.length <= 512 ? repo : null,
		/** The forge connection the repository comes through; null for the GitHub App. */
		connection: connection && connections.some((entry) => entry.id === connection) ? connection : null,
		/** `function`: opened from Functions → New → "From a repository" (D393). */
		kind: url.searchParams.get('kind') === 'function' ? ('function' as const) : null,
		imported
	};
};

function lines(value: string): Record<string, string> | undefined {
	const env: Record<string, string> = {};
	for (const raw of value.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const at = line.indexOf('=');
		if (at <= 0) continue;
		env[line.slice(0, at).trim()] = line.slice(at + 1);
	}
	return Object.keys(env).length ? env : undefined;
}

export const actions: Actions = {
	import: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const rawRuntime = formString(data, 'runtime');
		const runtime: ImportRuntime = (importRuntimes as readonly string[]).includes(rawRuntime) ? (rawRuntime as ImportRuntime) : 'static';
		const values = {
			repository: formString(data, 'repository'),
			connectionId: formString(data, 'connectionId'),
			branch: formString(data, 'branch'),
			name: formString(data, 'name'),
			slug: formString(data, 'slug'),
			framework: formString(data, 'framework'),
			runtime,
			rootDir: formString(data, 'rootDir') || '.',
			buildCommand: formString(data, 'buildCommand'),
			outputDir: formString(data, 'outputDir') || '.',
			command: formString(data, 'command'),
			engine: formString(data, 'engine'),
			port: formString(data, 'port'),
			env: String(data.get('env') ?? ''),
			dockerfile: formString(data, 'dockerfile'),
			composeFile: formString(data, 'composeFile'),
			socketActivation: formString(data, 'socketActivation') === 'off' ? 'off' : 'on',
			productionAccess: formString(data, 'productionAccess') || 'public',
			previewAccess: formString(data, 'previewAccess') || 'platform',
			pipelines: data.get('pipelines') !== null
		};
		const command = values.command.split(/\s+/).filter(Boolean);
		const parsed = githubImportSchema.safeParse({
			repository: values.repository,
			connectionId: values.connectionId || undefined,
			branch: values.branch || undefined,
			name: values.name || undefined,
			slug: values.slug || undefined,
			framework: values.framework || undefined,
			runtime,
			rootDir: values.rootDir,
			...(runtime === 'container' || runtime === 'compose'
				? {}
				: { buildCommand: values.buildCommand, outputDir: values.outputDir }),
			...(runtime === 'process'
				? {
						command: command.length ? command : undefined,
						engine: values.engine === 'node' ? 'node' : values.engine === 'bun' ? 'bun' : undefined,
						port: values.port ? Number(values.port) : undefined,
						socketActivation: values.socketActivation !== 'off',
						env: lines(values.env)
					}
				: {}),
			// D392: the Dockerfile builds in a pipeline job and deploys as a container.
			...(runtime === 'container'
				? {
						dockerfile: values.dockerfile || 'Dockerfile',
						port: values.port ? Number(values.port) : undefined,
						env: lines(values.env)
					}
				: {}),
			// D391: the compose file deploys as a stack.
			...(runtime === 'compose' ? { composeFile: values.composeFile || undefined } : {}),
			productionAccess: values.productionAccess,
			previewAccess: values.previewAccess,
			pipelines: values.pipelines
		});
		if (!parsed.success)
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues),
				values
			});
		let slug: string;
		try {
			const result = await core.githubImport.importRepository(principal, parsed.data);
			slug = result.project.slug;
		} catch (error) {
			return fail(failStatus(error), { ...toFormFailure(error), values });
		}
		// Container and compose imports have no Builder build to watch.
		redirect(
			303,
			runtime === 'container' || runtime === 'compose'
				? `/projects/${encodeURIComponent(slug)}`
				: `/projects/${encodeURIComponent(slug)}?tab=builds`
		);
	}
};
