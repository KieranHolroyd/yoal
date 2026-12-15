import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync } from 'fflate';
import { createDb } from '@yoal/db';
import { previewPathsMatch, isBotAuthor } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { normaliseForgeEvent } from './forges/events.ts';
import { branchDatabaseName, previewAppSlug, previewComment } from './pr-previews.ts';
import type { Core } from './index.ts';

/**
 * Pull request previews end to end (D400–D409) with mocked GitHub, GitLab and Gitea APIs: signed
 * webhook deliveries in, builds claimed and reported by a fake Builder, and every forge call the
 * preview makes (status, comment, deployment, inactive) recorded.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-previews-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const WEBHOOK_SECRET = 'app-webhook-secret-0123456789';
const INSTALLATION = 7;
const SHA_1 = 'a'.repeat(40);
const SHA_2 = 'b'.repeat(40);

interface Call {
	method: string;
	url: string;
	body: Record<string, unknown> | null;
}
const calls: Call[] = [];
let prFiles: string[] = ['src/index.ts'];
let commentCounter = 1000;

const githubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = String(input);
	const method = init?.method ?? 'GET';
	const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
	calls.push({ method, url, body });
	const path = url.replace(/^https:\/\/(api\.)?github\.com/, '');
	const installation = {
		id: INSTALLATION,
		account: { login: 'Acme', id: 99, type: 'Organization' },
		repository_selection: 'all',
		permissions: { contents: 'read', metadata: 'read', statuses: 'write', pull_requests: 'write', deployments: 'write' },
		suspended_at: null,
	};
	if (method === 'POST' && path === '/app-manifests/manifest-code-123/conversions')
		return Response.json(
			{ id: 42, slug: 'yoal-test', name: 'Yoal test', html_url: 'https://github.com/apps/yoal-test', owner: { login: 'Acme' }, pem: PEM, webhook_secret: WEBHOOK_SECRET, client_id: 'Iv1.client', client_secret: 'client-secret-xyz' },
			{ status: 201 },
		);
	if (method === 'GET' && path.startsWith('/app/installations?')) return Response.json([installation]);
	if (method === 'GET' && path === `/app/installations/${INSTALLATION}`) return Response.json(installation);
	if (method === 'POST' && path === `/app/installations/${INSTALLATION}/access_tokens`)
		return Response.json({ token: 'ghs_test', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
	if (method === 'POST' && path === '/login/oauth/access_token') return Response.json({ access_token: 'gho_user' });
	if (method === 'GET' && path.startsWith('/user/installations')) return Response.json({ total_count: 1, installations: [{ id: INSTALLATION }] });
	if (method === 'POST' && /\/statuses\/[0-9a-f]{40}$/.test(path)) return Response.json({ id: 1 }, { status: 201 });
	if (method === 'POST' && /\/issues\/\d+\/comments$/.test(path)) return Response.json({ id: ++commentCounter }, { status: 201 });
	if (method === 'PATCH' && /\/issues\/comments\/\d+$/.test(path)) return Response.json({ id: Number(path.split('/').pop()) });
	if (method === 'GET' && /\/pulls\/\d+\/files/.test(path)) return Response.json(prFiles.map((filename) => ({ filename })));
	if (method === 'POST' && /\/deployments$/.test(path)) return Response.json({ id: 555 }, { status: 201 });
	if (method === 'POST' && /\/deployments\/555\/statuses$/.test(path)) return Response.json({ id: 1 }, { status: 201 });
	return Response.json({ message: `Not Found: ${method} ${path}` }, { status: 404 });
}) as typeof fetch;

const forgeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = String(input);
	const method = init?.method ?? 'GET';
	const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
	calls.push({ method, url, body });
	const path = new URL(url).pathname;
	if (method === 'GET' && (path === '/api/v4/user' || path === '/api/v1/user')) return Response.json({ username: 'yoal', login: 'yoal' });
	if (method === 'GET' && path.endsWith('/hooks')) return Response.json([]);
	if (method === 'POST' && path.endsWith('/hooks')) return Response.json({ id: 1 }, { status: 201 });
	if (method === 'GET' && /\/merge_requests\/\d+\/diffs$/.test(path)) return Response.json(prFiles.map((name) => ({ new_path: name, old_path: name })));
	if (method === 'GET' && /\/pulls\/\d+\/files$/.test(path)) return Response.json(prFiles.map((filename) => ({ filename })));
	if (method === 'POST' && /\/merge_requests\/\d+\/notes$/.test(path)) return Response.json({ id: 77 }, { status: 201 });
	if (method === 'PUT' && /\/merge_requests\/\d+\/notes\/77$/.test(path)) return Response.json({ id: 77 });
	if (method === 'POST' && /\/issues\/\d+\/comments$/.test(path)) return Response.json({ id: 88 }, { status: 201 });
	if (method === 'PATCH' && /\/issues\/comments\/88$/.test(path)) return Response.json({ id: 88 });
	if (method === 'POST' && /\/statuses\//.test(path)) return Response.json({}, { status: 201 });
	if (method === 'POST' && /\/deployments$/.test(path)) return Response.json({ id: 9 }, { status: 201 });
	return Response.json({ message: `Not Found: ${method} ${path}` }, { status: 404 });
}) as typeof fetch;

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		githubFetch,
		forgeFetch,
	},
});
// Forge hosts in these tests are fictional; never resolve them.
core.ctx.forges.resolveHost = async () => ['93.184.216.34'];

const owner = buildPrincipal({ kind: 'user', userId: 'user_owner', orgId: 'org_1', role: 'owner', platformAdmin: true });
let builderNodeId = '';
let slugCounter = 0;

function sign(body: string, secret = WEBHOOK_SECRET): string {
	return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function githubPullRequest(input: {
	action: string;
	number: number;
	sha: string;
	fork?: boolean;
	author?: string;
	authorType?: string;
	merged?: boolean;
}): string {
	const base = 'Acme/app';
	return JSON.stringify({
		action: input.action,
		number: input.number,
		installation: { id: INSTALLATION },
		repository: { full_name: base },
		sender: { login: input.author ?? 'dev' },
		pull_request: {
			number: input.number,
			title: 'Add a thing',
			html_url: `https://github.com/${base}/pull/${input.number}`,
			merged: input.merged ?? false,
			user: { login: input.author ?? 'dev', type: input.authorType ?? 'User' },
			head: { sha: input.sha, ref: 'feature', repo: { full_name: input.fork ? 'someone/app' : base } },
			base: { ref: 'main', repo: { full_name: base } },
		},
	});
}

async function deliver(body: string) {
	return core.githubApp.handleWebhook(body, sign(body), 'pull_request');
}

async function staticProject(repoUrl = 'https://github.com/Acme/app.git', runtime: 'static' | 'process' = 'static') {
	const slug = `site-${++slugCounter}`;
	await core.projects.create(owner, { name: slug, slug, runtime, placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
	const project = core.projects.requireRow(owner, slug);
	core.builds.upsertGitSource(owner, project, {
		repoUrl,
		branch: 'main',
		rootDir: '.',
		buildCommand: 'bun run build',
		outputDir: 'dist',
		enabled: true,
	});
	return core.projects.requireRow(owner, slug);
}

/** The fake Builder: claim the next job, upload a site, report the result. */
async function runBuild(outcome: 'succeeded' | 'failed' = 'succeeded') {
	const job = await core.builds.claim(builderNodeId);
	if (!job) throw new Error('no build to claim');
	if (outcome === 'succeeded') await store.put(`builds/${job.buildId}.zip`, zipSync({ 'index.html': new TextEncoder().encode(`<p>${job.ref}</p>`) }));
	return core.builds.report(builderNodeId, job.buildId, { status: outcome, ...(outcome === 'failed' ? { error: 'bun run build exited 1' } : {}) });
}

/** Reporting is fire-and-forget from the build path; let its promises settle. */
async function settle() {
	for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 5));
}

const callsTo = (method: string, pattern: RegExp) => calls.filter((call) => call.method === method && pattern.test(call.url));

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	calls.length = 0;
	prFiles = ['src/index.ts'];
	opened.sqlite.run("UPDATE builds SET status = 'cancelled' WHERE status IN ('queued', 'building')");
	// Every test's project watches the same repository: only the current test's project previews.
	opened.sqlite.run('UPDATE preview_settings SET enabled = 0');
});

describe('setup', () => {
	test('GitHub App installed and linked, and a Builder node', async () => {
		const started = core.githubApp.startManifest(owner, { name: 'Yoal', owner: 'acme' });
		await core.githubApp.completeManifest(owner, 'manifest-code-123', started.state);
		const state = new URL(core.githubApp.installUrl(owner)!).searchParams.get('state')!;
		await core.githubApp.completeInstallation(owner, { installationId: INSTALLATION, code: 'oauth-code-123', state, setupAction: 'install' });
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'builder').token, name: 'builder' });
		core.nodes.setBuilder(owner, node.nodeId, true);
		builderNodeId = node.nodeId;
	});
});

describe('settings', () => {
	test('off by default; a static site previews into an environment', async () => {
		const project = await staticProject();
		const settings = core.previews.settings(owner, project);
		expect(settings).toMatchObject({ enabled: false, allowBots: false, allowForks: false, branchDatabases: false, strategy: 'environment', hasGitSource: true });
		// Nothing happens while previews are off.
		const result = await deliver(githubPullRequest({ action: 'opened', number: 1, sha: SHA_1 }));
		expect(result.previews).toEqual([]);
		expect(core.previews.list(owner, project)).toEqual([]);
		const updated = core.previews.updateSettings(owner, project, { enabled: true, watchPaths: ['src/**'] });
		expect(updated).toMatchObject({ enabled: true, watchPaths: ['src/**'], maxBranchDatabases: 3 });
		// A partial update keeps the rest.
		expect(core.previews.updateSettings(owner, project, { allowBots: true })).toMatchObject({ enabled: true, watchPaths: ['src/**'], allowBots: true });
		core.previews.updateSettings(owner, project, { enabled: false });
	});
});

describe('GitHub pull request lifecycle (static site)', () => {
	test('opened → build → ready → push → closed', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });

		// Opened: the pr-7 environment exists and a build of the PR head is queued.
		const opened7 = await deliver(githubPullRequest({ action: 'opened', number: 7, sha: SHA_1 }));
		expect(opened7.accepted).toBe(true);
		expect(opened7.previews).toHaveLength(1);
		let [preview] = core.previews.list(owner, project);
		expect(preview).toMatchObject({ number: 7, state: 'queued', provider: 'github', trusted: true, strategy: 'environment', environmentSlug: 'pr-7', headSha: SHA_1, pullRequestUrl: 'https://github.com/Acme/app/pull/7' });
		expect(core.environments.list(owner, project).map((env) => env.slug)).toContain('pr-7');
		const queued = opened.sqlite.query<{ ref: string; commit_sha: string; preview_id: string; project_id: string }, [string]>('SELECT ref, commit_sha, preview_id, project_id FROM builds WHERE id = ?').get(preview!.buildId!)!;
		expect(queued).toMatchObject({ ref: 'refs/pull/7/head', commit_sha: SHA_1, preview_id: preview!.id, project_id: project.id });
		// One pending status and one comment, through the installation token.
		const pending = callsTo('POST', /\/statuses\//);
		expect(pending).toHaveLength(1);
		expect(pending[0]!.body).toMatchObject({ state: 'pending', context: `yoal-preview/${project.slug}` });
		expect(callsTo('POST', /\/issues\/7\/comments$/)).toHaveLength(1);
		// Never a production build status for a preview build.
		expect(calls.some((call) => JSON.stringify(call.body ?? {}).includes(`yoal-build/${project.slug}`))).toBe(false);

		// The Builder deploys into pr-7, never production.
		calls.length = 0;
		await runBuild();
		await settle();
		[preview] = core.previews.list(owner, project);
		expect(preview).toMatchObject({ state: 'ready', previewUrl: `https://${project.slug}--pr-7.sites.test` });
		expect(core.projects.requireRow(owner, project.slug).productionDeploymentId).toBeNull();
		const pr7 = core.environments.list(owner, project).find((env) => env.slug === 'pr-7')!;
		expect(pr7.deploymentId).toBe(preview!.deploymentId);
		expect(callsTo('POST', /\/statuses\//).at(-1)!.body).toMatchObject({ state: 'success', target_url: preview!.previewUrl });
		const deployment = callsTo('POST', /\/deployments$/)[0]!;
		expect(deployment.body).toMatchObject({ environment: `${project.slug}-pr-7`, transient_environment: true, production_environment: false, ref: SHA_1 });
		expect(callsTo('POST', /\/deployments\/555\/statuses$/)[0]!.body).toMatchObject({ state: 'success', auto_inactive: true, environment_url: preview!.previewUrl });
		// The same comment is edited, not a second one posted.
		expect(callsTo('POST', /\/issues\/7\/comments$/)).toHaveLength(0);
		const edited = callsTo('PATCH', /\/issues\/comments\/\d+$/);
		expect(edited.length).toBeGreaterThan(0);
		expect(String(edited.at(-1)!.body!.body)).toContain(preview!.previewUrl!);

		// A push: a new build of the new head; the environment keeps serving the old one meanwhile.
		calls.length = 0;
		await deliver(githubPullRequest({ action: 'synchronize', number: 7, sha: SHA_2 }));
		[preview] = core.previews.list(owner, project);
		expect(preview).toMatchObject({ state: 'queued', headSha: SHA_2 });
		expect(callsTo('POST', /\/issues\/7\/comments$/)).toHaveLength(0);
		await runBuild();
		await settle();
		[preview] = core.previews.list(owner, project);
		expect(preview!.state).toBe('ready');

		// Merged: deployments, environment and route go; the GitHub deployment turns inactive.
		calls.length = 0;
		await deliver(githubPullRequest({ action: 'closed', number: 7, sha: SHA_2, merged: true }));
		[preview] = core.previews.list(owner, project);
		expect(preview).toMatchObject({ state: 'closed', previewUrl: null, message: 'The pull request was merged.' });
		expect(core.environments.list(owner, project).map((env) => env.slug)).not.toContain('pr-7');
		const live = opened.sqlite
			.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ? AND status != 'deleted'")
			.get(project.id)!;
		expect(live.n).toBe(0);
		expect(callsTo('POST', /\/deployments\/555\/statuses$/)[0]!.body).toMatchObject({ state: 'inactive' });
		expect(String(callsTo('PATCH', /\/issues\/comments\/\d+$/).at(-1)!.body!.body)).toContain('Removed');
		// A second close is a no-op.
		expect((await deliver(githubPullRequest({ action: 'closed', number: 7, sha: SHA_2 }))).previews).toEqual([]);
	});

	test('a failed build marks the preview failed; reopening builds again', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });
		await deliver(githubPullRequest({ action: 'opened', number: 8, sha: SHA_1 }));
		await runBuild('failed');
		await settle();
		expect(core.previews.get(owner, project, 8)).toMatchObject({ state: 'failed', message: 'bun run build exited 1' });
		expect(callsTo('POST', /\/statuses\//).at(-1)!.body).toMatchObject({ state: 'failure' });
		await deliver(githubPullRequest({ action: 'closed', number: 8, sha: SHA_1 }));
		await deliver(githubPullRequest({ action: 'reopened', number: 8, sha: SHA_1 }));
		expect(core.previews.get(owner, project, 8)).toMatchObject({ state: 'queued', closedAt: null, environmentSlug: 'pr-8' });
	});

	test('a build that finishes after the pull request closed deploys nothing', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });
		await deliver(githubPullRequest({ action: 'opened', number: 9, sha: SHA_1 }));
		const job = await core.builds.claim(builderNodeId);
		await deliver(githubPullRequest({ action: 'closed', number: 9, sha: SHA_1 }));
		// The close cancelled the build; the Builder's late report is refused.
		await expect(core.builds.report(builderNodeId, job!.buildId, { status: 'succeeded' })).rejects.toThrow('cancelled');
		const live = opened.sqlite.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM deployments WHERE project_id = ? AND status != 'deleted'").get(project.id)!;
		expect(live.n).toBe(0);
	});

	test('manual teardown from Yoal', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });
		await deliver(githubPullRequest({ action: 'opened', number: 10, sha: SHA_1 }));
		await runBuild();
		await settle();
		const viewer = buildPrincipal({ kind: 'user', userId: 'user_viewer', orgId: 'org_1', role: 'viewer' });
		await expect(core.previews.remove(viewer, project, 10)).rejects.toThrow();
		const removed = await core.previews.remove(owner, project, 10);
		expect(removed).toMatchObject({ state: 'closed', previewUrl: null });
		expect(core.environments.list(owner, project).map((env) => env.slug)).not.toContain('pr-10');
	});
});

describe('safety gates', () => {
	test('fork pull requests are refused unless the project allows them', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });
		await deliver(githubPullRequest({ action: 'opened', number: 20, sha: SHA_1, fork: true }));
		expect(core.previews.get(owner, project, 20)).toMatchObject({ state: 'refused', trusted: false, buildId: null });
		expect(core.environments.list(owner, project).map((env) => env.slug)).not.toContain('pr-20');
		// No failing check for a refusal, but the comment explains it.
		expect(callsTo('POST', /\/statuses\//)).toHaveLength(0);
		expect(String(callsTo('POST', /\/issues\/20\/comments$/)[0]!.body!.body)).toContain('fork');

		core.previews.updateSettings(owner, project, { allowForks: true });
		await deliver(githubPullRequest({ action: 'synchronize', number: 20, sha: SHA_2, fork: true }));
		expect(core.previews.get(owner, project, 20)).toMatchObject({ state: 'queued', trusted: false });
	});

	test('bot pull requests are skipped silently unless opted in', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });
		await deliver(githubPullRequest({ action: 'opened', number: 21, sha: SHA_1, author: 'dependabot[bot]', authorType: 'Bot' }));
		expect(core.previews.get(owner, project, 21)).toMatchObject({ state: 'skipped', buildId: null });
		expect(callsTo('POST', /\/issues\/21\/comments$/)).toHaveLength(0);
		core.previews.updateSettings(owner, project, { allowBots: true });
		await deliver(githubPullRequest({ action: 'synchronize', number: 21, sha: SHA_2, author: 'dependabot[bot]', authorType: 'Bot' }));
		expect(core.previews.get(owner, project, 21).state).toBe('queued');
	});

	test('watch paths skip pull requests that touch none of them', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true, watchPaths: ['site/**', '!site/**/*.md'] });
		prFiles = ['docs/readme.md', 'site/notes.md'];
		await deliver(githubPullRequest({ action: 'opened', number: 22, sha: SHA_1 }));
		expect(core.previews.get(owner, project, 22)).toMatchObject({ state: 'skipped', buildId: null });
		expect(callsTo('POST', /\/statuses\//)[0]!.body).toMatchObject({ state: 'success' });
		prFiles = ['site/index.html'];
		await deliver(githubPullRequest({ action: 'synchronize', number: 22, sha: SHA_2 }));
		expect(core.previews.get(owner, project, 22).state).toBe('queued');
	});

	test('other actions (labels, edits) do nothing', async () => {
		const project = await staticProject();
		core.previews.updateSettings(owner, project, { enabled: true });
		expect((await deliver(githubPullRequest({ action: 'labeled', number: 23, sha: SHA_1 }))).previews).toEqual([]);
		expect(core.previews.list(owner, project)).toEqual([]);
	});
});

describe('preview apps (process projects)', () => {
	test('a hidden project with one replica, idle stop and no secrets; purged on close', async () => {
		const project = await staticProject('https://github.com/Acme/app.git', 'process');
		core.workloads.setSpec(owner, project, {
			runtime: 'process',
			command: ['bun', 'run', 'start'],
			env: { MODE: 'demo' },
			secrets: [],
			replicas: 2,
		} as never);
		const parent = core.projects.requireRow(owner, project.slug);
		expect(core.previews.updateSettings(owner, parent, { enabled: true, allowForks: true }).strategy).toBe('app');

		await deliver(githubPullRequest({ action: 'opened', number: 30, sha: SHA_1 }));
		const preview = core.previews.get(owner, parent, 30);
		expect(preview).toMatchObject({ state: 'queued', strategy: 'app', previewProjectSlug: previewAppSlug(parent.slug, 30) });
		const app = core.projects.requireRow(owner, preview.previewProjectSlug!);
		const spec = core.workloads.projectSpec(app)!;
		expect(spec).toMatchObject({ runtime: 'process', replicas: 1, idleStopSeconds: 900, env: { MODE: 'demo' }, secrets: [] });
		// Preview access, not public production access.
		expect(app.productionAccess).toBe(parent.previewAccess);
		// Hidden from the project list; the build targets the preview app.
		expect(core.projects.list(owner).map((entry) => entry.slug)).not.toContain(app.slug);
		const build = opened.sqlite.query<{ project_id: string }, [string]>('SELECT project_id FROM builds WHERE id = ?').get(preview.buildId!)!;
		expect(build.project_id).toBe(app.id);
		// Previews cannot be configured on the preview app itself.
		expect(() => core.previews.updateSettings(owner, app, { enabled: true })).toThrow('preview app');

		// A fork's preview app gets no project variables.
		await deliver(githubPullRequest({ action: 'opened', number: 31, sha: SHA_1, fork: true }));
		const forkApp = core.projects.requireRow(owner, core.previews.get(owner, parent, 31).previewProjectSlug!);
		expect(core.workloads.projectSpec(forkApp)!.env).toEqual({});

		await deliver(githubPullRequest({ action: 'closed', number: 30, sha: SHA_1 }));
		expect(core.previews.get(owner, parent, 30).state).toBe('closed');
		expect(opened.sqlite.query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM projects WHERE id = ?').get(app.id)!.n).toBe(0);
	});

	test('branch databases: one restore per attached database, capped, dropped on close', async () => {
		const project = await staticProject('https://github.com/Acme/app.git', 'process');
		core.workloads.setSpec(owner, project, { runtime: 'process', command: ['bun', 'run', 'start'] } as never);
		const parent = core.projects.requireRow(owner, project.slug);
		const db = core.databases.create(owner, { name: `${parent.slug}-db` });
		core.databases.attach(owner, parent, { database: db.name });
		core.previews.updateSettings(owner, parent, { enabled: true, branchDatabases: true, maxBranchDatabases: 1 });

		// No backup yet: a clear refusal, nothing half-built.
		await deliver(githubPullRequest({ action: 'opened', number: 40, sha: SHA_1 }));
		expect(core.previews.get(owner, parent, 40)).toMatchObject({ state: 'refused' });
		expect(core.previews.get(owner, parent, 40).message).toContain('no completed backup');

		const backup = core.databases.createBackup(owner, db.name);
		opened.sqlite.run("UPDATE database_backups SET status = 'ok' WHERE id = ?", [backup.id]);
		await deliver(githubPullRequest({ action: 'synchronize', number: 40, sha: SHA_2 }));
		const preview = core.previews.get(owner, parent, 40);
		expect(preview.state).toBe('queued');
		expect(preview.databases).toEqual([branchDatabaseName(db.name, 40)]);
		const app = core.projects.requireRow(owner, preview.previewProjectSlug!);
		expect(core.databases.attachments(owner, app).map((entry) => entry.databaseName)).toEqual([branchDatabaseName(db.name, 40)]);
		// Pushing again does not branch again.
		await deliver(githubPullRequest({ action: 'synchronize', number: 40, sha: SHA_1 }));
		expect(core.previews.get(owner, parent, 40).databases).toHaveLength(1);

		// The cap: one branch database per project at a time.
		await deliver(githubPullRequest({ action: 'opened', number: 41, sha: SHA_1 }));
		expect(core.previews.get(owner, parent, 41)).toMatchObject({ state: 'refused' });
		expect(core.previews.get(owner, parent, 41).message).toContain('branch database cap');

		// Untrusted pull requests never get one.
		core.previews.updateSettings(owner, parent, { allowForks: true, maxBranchDatabases: 5 });
		await deliver(githubPullRequest({ action: 'opened', number: 42, sha: SHA_1, fork: true }));
		expect(core.previews.get(owner, parent, 42)).toMatchObject({ state: 'queued', databases: [] });

		await deliver(githubPullRequest({ action: 'closed', number: 40, sha: SHA_1 }));
		const dropped = opened.sqlite
			.query<{ deleted_at: number | null; purge_requested_at: number | null }, [string]>('SELECT deleted_at, purge_requested_at FROM databases WHERE name = ?')
			.get(branchDatabaseName(db.name, 40))!;
		expect(dropped.deleted_at).not.toBeNull();
		expect(dropped.purge_requested_at).not.toBeNull();
	});
});

describe('GitLab merge requests and Gitea pull requests', () => {
	async function connect(kind: 'gitlab' | 'gitea', baseUrl: string) {
		const view = await core.forges.create(owner, { kind, baseUrl, token: 'forge-token-0123456789' });
		const row = opened.sqlite.query<{ webhook_secret_sealed: string }, [string]>('SELECT webhook_secret_sealed FROM forge_connections WHERE id = ?').get(view.id)!;
		return { id: view.id, secret: core.ctx.secrets.open('org_1', row.webhook_secret_sealed) };
	}

	test('GitLab: open → push → merge', async () => {
		const connection = await connect('gitlab', 'https://gitlab.example');
		const project = await staticProject('https://gitlab.example/acme/web.git');
		core.previews.updateSettings(owner, project, { enabled: true, watchPaths: ['src/**'] });
		const mr = (action: string, sha: string, extra: Record<string, unknown> = {}) =>
			JSON.stringify({
				object_kind: 'merge_request',
				user: { username: 'dev' },
				project: { path_with_namespace: 'acme/web' },
				object_attributes: {
					iid: 5,
					action,
					title: 'Tweak',
					url: 'https://gitlab.example/acme/web/-/merge_requests/5',
					source_branch: 'tweak',
					target_branch: 'main',
					source_project_id: 1,
					target_project_id: 1,
					last_commit: { id: sha },
					...extra,
				},
			});
		const send = (body: string) => core.forges.handleWebhook(connection.id, body, { get: (name: string) => ({ 'x-gitlab-event': 'Merge Request Hook', 'x-gitlab-token': connection.secret })[name] ?? null });

		expect((await send(mr('open', SHA_1))).previews).toHaveLength(1);
		let preview = core.previews.get(owner, project, 5);
		expect(preview).toMatchObject({ provider: 'gitlab', state: 'queued', environmentSlug: 'pr-5', pullRequestUrl: 'https://gitlab.example/acme/web/-/merge_requests/5' });
		expect(opened.sqlite.query<{ ref: string }, [string]>('SELECT ref FROM builds WHERE id = ?').get(preview.buildId!)!.ref).toBe('refs/merge-requests/5/head');
		expect(callsTo('POST', /\/merge_requests\/5\/notes$/)).toHaveLength(1);
		expect(callsTo('GET', /\/merge_requests\/5\/diffs/)).toHaveLength(1);

		await runBuild();
		await settle();
		preview = core.previews.get(owner, project, 5);
		expect(preview.state).toBe('ready');
		expect(callsTo('POST', /\/projects\/acme%2Fweb\/deployments$/)[0]!.body).toMatchObject({ environment: `${project.slug}-pr-5`, sha: SHA_1 });
		expect(callsTo('PUT', /\/notes\/77$/).length).toBeGreaterThan(0);

		await send(mr('update', SHA_2, { oldrev: SHA_1 }));
		expect(core.previews.get(owner, project, 5)).toMatchObject({ state: 'queued', headSha: SHA_2 });

		await send(mr('merge', SHA_2));
		expect(core.previews.get(owner, project, 5)).toMatchObject({ state: 'closed', message: 'The pull request was merged.' });
		expect(core.environments.list(owner, project).map((env) => env.slug)).not.toContain('pr-5');
	});

	test('Gitea: opened → closed', async () => {
		const connection = await connect('gitea', 'https://gitea.example');
		const project = await staticProject('https://gitea.example/acme/site.git');
		core.previews.updateSettings(owner, project, { enabled: true });
		const pr = (action: string, sha: string) =>
			JSON.stringify({
				action,
				number: 3,
				repository: { full_name: 'acme/site' },
				sender: { login: 'dev' },
				pull_request: {
					number: 3,
					title: 'Fix',
					html_url: 'https://gitea.example/acme/site/pulls/3',
					user: { login: 'dev' },
					head: { sha, ref: 'fix', repo: { full_name: 'acme/site' } },
					base: { ref: 'main', repo: { full_name: 'acme/site' } },
				},
			});
		const send = (body: string) => {
			const signature = createHmac('sha256', connection.secret).update(body).digest('hex');
			return core.forges.handleWebhook(connection.id, body, { get: (name: string) => ({ 'x-gitea-event': 'pull_request', 'x-gitea-signature': signature })[name] ?? null });
		};
		await send(pr('opened', SHA_1));
		expect(core.previews.get(owner, project, 3)).toMatchObject({ provider: 'gitea', state: 'queued' });
		expect(callsTo('POST', /\/repos\/acme\/site\/issues\/3\/comments$/)).toHaveLength(1);
		await send(pr('closed', SHA_1));
		expect(core.previews.get(owner, project, 3).state).toBe('closed');
		expect(callsTo('PATCH', /\/issues\/comments\/88$/).length).toBeGreaterThan(0);
	});
});

describe('helpers', () => {
	test('names stay within the slug limit and keep the number', () => {
		expect(previewAppSlug('shop', 12)).toBe('shop-pr-12');
		const long = previewAppSlug('a-very-long-project-slug-that-fills-forty', 12345);
		expect(long.length).toBeLessThanOrEqual(40);
		expect(long.endsWith('-pr-12345')).toBe(true);
		expect(long).not.toContain('--');
	});

	test('watched paths follow the pipeline syntax and never skip on an unknown list', () => {
		expect(previewPathsMatch([], ['x'])).toBe(true);
		expect(previewPathsMatch(['src/**'], null)).toBe(true);
		expect(previewPathsMatch(['src/**'], ['docs/a.md'])).toBe(false);
		expect(previewPathsMatch(['src/**', '!src/**/*.md'], ['src/readme.md'])).toBe(false);
		expect(previewPathsMatch(['src/**', '!src/**/*.md'], ['src/readme.md', 'src/a.ts'])).toBe(true);
	});

	test('bots by type or name', () => {
		expect(isBotAuthor('dependabot[bot]')).toBe(true);
		expect(isBotAuthor('renovate')).toBe(true);
		expect(isBotAuthor('project_12_bot_ab12')).toBe(true);
		expect(isBotAuthor('someone', 'Bot')).toBe(true);
		expect(isBotAuthor('kieran')).toBe(false);
	});

	test('GitLab close and merge normalise to closed', () => {
		const event = (action: string) =>
			normaliseForgeEvent('gitlab', 'Merge Request Hook', {
				object_kind: 'merge_request',
				user: { username: 'dev', bot: action === 'open' },
				project: { path_with_namespace: 'g/p' },
				object_attributes: { iid: 1, action, last_commit: { id: SHA_1 }, source_project_id: 1, target_project_id: 2 },
			});
		expect(event('close')).toMatchObject({ action: 'closed', merged: false, sameRepository: false });
		expect(event('merge')).toMatchObject({ action: 'closed', merged: true });
		expect(event('open')).toMatchObject({ action: 'opened', authorIsBot: true });
	});

	test('the comment names the state, URL and commit', () => {
		const body = previewComment(
			{
				id: 'prv_1',
				projectSlug: 'shop',
				provider: 'github',
				number: 1,
				title: null,
				pullRequestUrl: null,
				headRef: 'f',
				baseRef: 'main',
				headSha: SHA_1,
				author: 'dev',
				trusted: true,
				state: 'ready',
				message: null,
				strategy: 'environment',
				previewUrl: 'https://shop--pr-1.sites.test',
				environmentSlug: 'pr-1',
				previewProjectSlug: null,
				databases: [],
				buildId: null,
				deploymentId: null,
				createdAt: '2026-12-15T00:00:00.000Z',
				updatedAt: '2026-12-15T00:00:00.000Z',
				closedAt: null,
			},
			'https://control.test/projects/shop?tab=pulls',
		);
		expect(body).toContain('<!-- yoal-preview:shop -->');
		expect(body).toContain('✅ Ready');
		expect(body).toContain('(https://shop--pr-1.sites.test)');
		expect(body).toContain('`aaaaaaa`');
	});
});
