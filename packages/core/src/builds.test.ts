import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyBuildTrust } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { zipSync } from 'fflate';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-builds-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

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
		now: () => clock,
	},
});

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const WEBHOOK_SECRET = 'webhook-secret-0123456789';
let slugCounter = 0;

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	opened.sqlite.run('DELETE FROM builds');
	clock = Date.now();
});

async function projectWithSource(options: { webhookSecret?: boolean } = {}): Promise<{
	project: ReturnType<typeof core.projects.requireRow>;
	builderNodeId: string;
}> {
	const slug = `build-app-${++slugCounter}`;
	const created = await core.projects.create(principal, {
		name: slug,
		slug,
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	core.builds.upsertGitSource(principal, core.projects.requireRow(principal, created.slug), {
		repoUrl: 'https://github.com/acme/app.git',
		branch: 'main',
		rootDir: '.',
		buildCommand: 'bun install && bun run build',
		outputDir: 'dist',
		...(options.webhookSecret === false ? {} : { webhookSecret: WEBHOOK_SECRET }),
		enabled: true,
	});
	const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, `builder-${slugCounter}`).token, name: `builder-${slugCounter}` });
	core.nodes.setBuilder(principal, node.nodeId, true);
	return {
		project: core.projects.requireRow(principal, created.slug),
		builderNodeId: node.nodeId,
	};
}

describe('github webhook', () => {
	const payload = JSON.stringify({
		ref: 'refs/heads/main',
		after: 'abc123def456',
		head_commit: { message: 'Ship it' },
	});

	test('rejects an invalid signature', async () => {
		const { project } = await projectWithSource();
		await expect(core.builds.handleGithubWebhook(project, payload, 'sha256=deadbeef', 'push')).rejects.toMatchObject({
			code: 'unauthorized',
			status: 401,
		});
	});
});

describe('build dependency cache isolation and clearing', () => {
	test('classifyBuildTrust marks only the configured default branch as trusted', () => {
		expect(classifyBuildTrust('main', 'main')).toBe('trusted');
		expect(classifyBuildTrust('refs/heads/main', 'main')).toBe('trusted');
		expect(classifyBuildTrust('production', 'refs/heads/production')).toBe('trusted');
		expect(classifyBuildTrust('feature/branch', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('refs/pull/42/head', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('refs/pull/42/merge', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('refs/merge-requests/3/head', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('pull/9/head', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('refs/tags/v1.0.0', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('deadbeef1234', 'main')).toBe('untrusted');
		expect(classifyBuildTrust('refs/pull/1/head', 'refs/pull/1/head')).toBe('untrusted');
		expect(classifyBuildTrust('', 'main')).toBe('untrusted');
	});

	test('claim populates projectId, trust level and cacheEpoch', async () => {
		const { project, builderNodeId } = await projectWithSource();

		core.builds.enqueue(principal, project, { ref: 'main', promote: true });
		const trustedJob = await core.builds.claim(builderNodeId);
		expect(trustedJob).not.toBeNull();
		expect(trustedJob!.projectId).toBe(project.id);
		expect(trustedJob!.trust).toBe('trusted');
		expect(trustedJob!.cacheEpoch).toBe(0);
		await core.builds.report(builderNodeId, trustedJob!.buildId, { status: 'failed', error: 'done' });

		core.builds.enqueue(principal, project, { ref: 'refs/pull/17/head', promote: false });
		const prJob = await core.builds.claim(builderNodeId);
		expect(prJob).not.toBeNull();
		expect(prJob!.projectId).toBe(project.id);
		expect(prJob!.trust).toBe('untrusted');
		expect(prJob!.cacheEpoch).toBe(0);
	});

	test('clearCache increments cacheEpoch per project, updates gitSource view and enforces permissions', async () => {
		const first = await projectWithSource();
		const second = await projectWithSource();
		const viewer = buildPrincipal({ kind: 'user', userId: 'user_viewer', orgId: 'org_1', role: 'viewer' });

		expect(() => core.builds.clearCache(viewer, first.project)).toThrow(/permission|forbidden/i);

		expect(core.builds.gitSource(principal, first.project)?.cacheEpoch).toBe(0);
		expect(core.builds.gitSource(principal, first.project)?.cacheClearedAt).toBeNull();

		const r1 = core.builds.clearCache(principal, first.project);
		expect(r1.projectId).toBe(first.project.id);
		expect(r1.cacheEpoch).toBe(1);
		expect(r1.clearedAt).toBeTruthy();

		const r2 = core.builds.clearCache(principal, first.project);
		expect(r2.cacheEpoch).toBe(2);

		// Second project's cache epoch is unaffected.
		expect(core.builds.gitSource(principal, first.project)?.cacheEpoch).toBe(2);
		expect(core.builds.gitSource(principal, second.project)?.cacheEpoch).toBe(0);

		// Claimed job receives the new epoch.
		core.builds.enqueue(principal, first.project, { ref: 'main', promote: true });
		const job = await core.builds.claim(first.builderNodeId);
		expect(job?.cacheEpoch).toBe(2);
	});
});

describe('latest build wins', () => {
	test('an app build that finishes after a newer build deployed is cancelled, not deployed', async () => {
		const slug = 'build-latest';
		await core.projects.create(principal, { name: slug, slug, runtime: 'process', placement: 'auto', productionAccess: 'public', previewAccess: 'platform' });
		core.workloads.setSpec(principal, core.projects.requireRow(principal, slug), {
			runtime: 'process',
			command: ['bun', 'run', 'start'],
			port: 3000,
			memoryMb: 128,
			cpus: 1,
			healthPath: '/',
			socketActivation: true,
			env: {},
			secrets: [],
		});
		core.builds.upsertGitSource(principal, core.projects.requireRow(principal, slug), {
			repoUrl: 'https://github.com/acme/app.git',
			branch: 'main',
			rootDir: '.',
			buildCommand: 'bun install',
			outputDir: '.',
			enabled: true,
		});
		const builders = ['latest-a', 'latest-b'].map((name) => {
			const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, name).token, name });
			core.nodes.setBuilder(principal, node.nodeId, true);
			return node.nodeId;
		});
		const older = core.builds.enqueue(principal, core.projects.requireRow(principal, slug), { ref: 'main', promote: true });
		clock += 1_000;
		const newer = core.builds.enqueue(principal, core.projects.requireRow(principal, slug), { ref: 'main', promote: true });
		const olderJob = await core.builds.claim(builders[0]!);
		const newerJob = await core.builds.claim(builders[1]!);
		expect([olderJob?.buildId, newerJob?.buildId]).toEqual([older.id, newer.id]);
		const release = (text: string) =>
			zipSync({ 'index.js': new TextEncoder().encode(text), 'package.json': new TextEncoder().encode('{"name":"app"}') });

		// The newer build finishes first and deploys; the older one finishing later must not replace it.
		await store.put(`builds/${newer.id}.zip`, release('console.log("new")'));
		const landed = await core.builds.report(builders[1]!, newer.id, { status: 'succeeded' });
		await store.put(`builds/${older.id}.zip`, release('console.log("old")'));
		const late = await core.builds.report(builders[0]!, older.id, { status: 'succeeded' });

		expect(landed.status).toBe('succeeded');
		expect(late.status).toBe('cancelled');
		expect(late.error).toMatch(/Superseded/);
		const project = core.projects.requireRow(principal, slug);
		expect(project.productionDeploymentId).toBe(landed.deploymentId!);
		expect(core.workloads.view(project)?.deploymentId).toBe(landed.deploymentId!);
	});
});
