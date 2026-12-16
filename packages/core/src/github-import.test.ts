import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { GitRepositoryView, PipelineClaimRequestInput, PipelineResolveClaim } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import type { GithubPathContent } from './github-app.ts';
import { effectiveRuntime } from './runtime-tier.ts';

/**
 * Repository import against fixture repositories (D390–D392): the GitHub App is replaced by a
 * reader over `packages/contracts/fixtures/build-detect/<name>`.
 */
const FIXTURES = join(import.meta.dir, '..', '..', 'contracts', 'fixtures', 'build-detect');
const dir = mkdtempSync(join(tmpdir(), 'yoal-import-'));
const opened = createDb({ path: ':memory:' });
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

function repository(name: string): GitRepositoryView {
	return {
		provider: 'github',
		connectionId: null,
		fullName: `acme/${name}`,
		owner: 'acme',
		name,
		private: false,
		archived: false,
		defaultBranch: 'main',
		cloneUrl: `https://github.com/acme/${name}.git`,
		htmlUrl: `https://github.com/acme/${name}`,
		pushedAt: null,
		key: `github.com/acme/${name}`,
	};
}

function setRegistry(enabled: boolean) {
	const value = JSON.stringify({ enabled, nodeId: enabled ? 'node_registry' : null });
	opened.sqlite.run("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES ('registry.config', ?, ?)", [value, Date.now()]);
}

beforeAll(() => {
	opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT)');
	opened.sqlite.run("INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES ('org_1', 'Acme', 'acme', '2026-01-01T00:00:00.000Z')");
	const git = core.ctx.git as unknown as {
		repository: (orgId: string, ref: { fullName: string }) => Promise<GitRepositoryView | null>;
		readPath: (orgId: string, ref: { fullName: string }, path: string) => Promise<GithubPathContent | null>;
	};
	git.repository = async (_orgId, ref) => {
		const name = ref.fullName.split('/')[1]!;
		return existsSync(join(FIXTURES, name)) ? repository(name) : null;
	};
	git.readPath = async (_orgId, ref, path) => {
		const root = join(FIXTURES, ref.fullName.split('/')[1]!);
		const target = path === '.' ? root : join(root, path);
		if (!existsSync(target)) return null;
		if (statSync(target).isDirectory())
			return {
				kind: 'dir',
				entries: readdirSync(target).map((name) => ({ name, path: name, type: statSync(join(target, name)).isDirectory() ? 'dir' : 'file' })),
			};
		return { kind: 'file', text: readFileSync(target, 'utf8') };
	};
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('detect', () => {
	test('Python, with the files that decided it and no compose', async () => {
		const found = await core.githubImport.detect(owner, { repository: 'acme/flask' });
		expect(found.preset).toMatchObject({ id: 'python', runtime: 'process' });
		expect(found.detection).toMatchObject({ matched: true, packageManager: null, dockerfile: null });
		expect(found.compose).toBeNull();
	});

	test('package manager from the lockfile', async () => {
		const found = await core.githubImport.detect(owner, { repository: 'acme/astro-npm' });
		expect(found.preset.buildCommand).toBe('npm ci && npm run build');
		expect(found.detection?.packageManager).toMatchObject({ name: 'npm', from: 'package-lock.json' });
	});

	test('a compose file of prebuilt images pre-selects compose and shows its services', async () => {
		const found = await core.githubImport.detect(owner, { repository: 'acme/compose-images' });
		expect(found.preset.id).toBe('compose');
		expect(found.compose).toMatchObject({ path: 'compose.yaml', services: ['web'], unsupported: [], error: null });
	});

	test('compose with build: lists the unsupported key; the Dockerfile is preferred only when images can be built', async () => {
		setRegistry(false);
		const off = await core.githubImport.detect(owner, { repository: 'acme/compose-build' });
		expect(off.imageBuilds).toMatchObject({ available: false });
		expect(off.preset.id).not.toBe('dockerfile');
		expect(off.compose?.unsupported.map((entry) => entry.path)).toEqual(['services.web.build']);
		setRegistry(true);
		const on = await core.githubImport.detect(owner, { repository: 'acme/compose-build' });
		expect(on.preset.id).toBe('dockerfile');
		expect(on.hasDockerfile).toBe(true);
	});

	test('nothing recognisable is reported as unmatched', async () => {
		const found = await core.githubImport.detect(owner, { repository: 'acme/empty' });
		expect(found.detection?.matched).toBe(false);
	});
});

describe('import', () => {
	test('a compose file with unsupported keys is refused before the project exists, listing each', async () => {
		const before = core.projects.list(owner).length;
		await expect(
			core.githubImport.importRepository(owner, { repository: 'acme/compose-build', runtime: 'compose', composeFile: 'docker-compose.yml', slug: 'stack-x' }),
		).rejects.toThrow(/services\.web\.build: `build` is not supported/);
		expect(core.projects.list(owner).length).toBe(before);
	});

	test('a Go process app keeps socket activation off and gets a git source', async () => {
		const result = await core.githubImport.importRepository(owner, {
			repository: 'acme/go',
			runtime: 'process',
			slug: 'go-api',
			buildCommand: 'CGO_ENABLED=0 go build -trimpath -o .yoal/out/app .',
			outputDir: '.yoal/out',
			command: ['./app'],
			port: 8080,
			socketActivation: false,
		});
		const project = core.projects.requireRow(owner, result.project.slug);
		expect(core.workloads.projectSpec(project)).toMatchObject({ command: ['./app'], port: 8080, socketActivation: false });
		expect(core.builds.gitSource(owner, project)).toMatchObject({ outputDir: '.yoal/out', branch: 'main' });
		expect(result.build).not.toBeNull();
	});

	test('a Dockerfile import builds in a pipeline job from an implicit workflow (D392)', async () => {
		setRegistry(true);
		const result = await core.githubImport.importRepository(owner, { repository: 'acme/dockerfile-node', runtime: 'container', slug: 'svc', port: 8080 });
		expect(result.warnings).toEqual([]);
		expect(result.build).toBeNull();
		const imageBuild = result.imageBuild!;
		expect(imageBuild.repository).toBe('dockerfile-node');
		expect(imageBuild.trigger).toStartWith('ptr_');
		const project = core.projects.requireRow(owner, 'svc');
		expect(core.workloads.projectSpec(project)).toMatchObject({ runtime: 'container', port: 8080 });
		expect(core.pipelines.listProjectLinks(owner, imageBuild.repository).map((link) => link.projectSlug)).toEqual(['svc']);

		// A Builder resolves the dispatch: the repository commits no workflow, the implicit one runs.
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'builder').token, name: 'builder' });
		core.nodes.setBuilder(owner, node.nodeId, true);
		const labels: PipelineClaimRequestInput = { labels: ['linux', 'x64'], capacity: 1, isolation: 'sandbox' };
		const claim = (await core.pipelines.engine.claim(node.nodeId, labels)) as PipelineResolveClaim;
		expect(claim.kind).toBe('resolve');
		const runIds = core.pipelines.engine.resolveTrigger(core.pipelines.engine.authenticateTrigger(claim.token), { sha: 'a'.repeat(40), files: [] });
		expect(runIds).toHaveLength(1);
		const run = opened.sqlite.query<{ workflow_path: string; status: string }, [string]>('SELECT workflow_path, status FROM pipeline_runs WHERE id = ?').get(runIds[0]!);
		expect(run?.workflow_path).toBe('.yoal/workflows/yoal-image-svc.yml');
		expect(run?.status).not.toBe('completed');
	});

	test('a Dockerfile import is refused while the registry is off', async () => {
		setRegistry(false);
		await expect(core.githubImport.importRepository(owner, { repository: 'acme/dockerfile-node', runtime: 'container', slug: 'svc-off' })).rejects.toThrow(
			/registry/,
		);
	});

	test('a function import builds the bundle on the Builder (D393)', async () => {
		const result = await core.githubImport.importRepository(owner, {
			repository: 'acme/worker',
			runtime: 'function',
			slug: 'fn-x',
			buildCommand: 'npm ci && yoal functions bundle --out .yoal/function',
			outputDir: '.yoal/function',
		});
		const project = core.projects.requireRow(owner, result.project.slug);
		expect(effectiveRuntime(project)).toBe('function');
		expect(core.builds.gitSource(owner, project)?.outputDir).toBe('.yoal/function');
		// The Builder learns the project's secret names (never values) to bind them like yoal deploy.
		await core.secrets.set(owner, { name: 'API_KEY', value: 'never-sent-to-the-builder', projectId: project.id });
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'fn-builder').token, name: 'fn-builder' });
		core.nodes.setBuilder(owner, node.nodeId, true);
		let job = await core.builds.claim(node.nodeId);
		// Earlier tests queued builds too; claim until this project's job comes up.
		while (job && job.buildId !== result.build!.id) {
			await core.builds.report(node.nodeId, job.buildId, { status: 'failed', error: 'test' });
			job = await core.builds.claim(node.nodeId);
		}
		expect(job?.env).toEqual({ YOAL_PROJECT_SECRETS: 'API_KEY' });
		expect(JSON.stringify(job)).not.toContain('never-sent-to-the-builder');
	});
});
