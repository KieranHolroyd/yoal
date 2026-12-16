import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { PipelineRepositoryCreate } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import type { GithubPathContent } from './github-app.ts';

/** "Check workflows" (D394) over fixture workflow files served as a GitHub repository's `.yoal/workflows`. */
const FIXTURES = join(import.meta.dir, '..', '..', 'contracts', 'fixtures', 'pipeline-lint');
const dir = mkdtempSync(join(tmpdir(), 'yoal-check-'));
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
const reads: Array<{ fullName: string; path: string; ref: string | undefined }> = [];

beforeAll(() => {
	const git = core.ctx.git as unknown as {
		readPath: (orgId: string, ref: { fullName: string }, path: string, gitRef?: string) => Promise<GithubPathContent | null>;
	};
	git.readPath = async (_orgId, ref, path, gitRef) => {
		reads.push({ fullName: ref.fullName, path, ref: gitRef });
		if (ref.fullName === 'acme/locked') throw new Error("Yoal's GitHub App cannot reach acme/locked");
		if (path === '.yoal/workflows')
			return {
				kind: 'dir',
				entries: [
					...readdirSync(FIXTURES).map((name) => ({ name, path: `.yoal/workflows/${name}`, type: 'file' as const })),
					{ name: 'README.md', path: '.yoal/workflows/README.md', type: 'file' as const },
					{ name: 'nested', path: '.yoal/workflows/nested', type: 'dir' as const },
				],
			};
		const name = path.replace('.yoal/workflows/', '');
		return { kind: 'file', text: readFileSync(join(FIXTURES, name), 'utf8') };
	};
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const create = (input: Partial<PipelineRepositoryCreate> & { name: string; cloneUrl: string }) =>
	core.pipelines.createRepository(owner, { defaultBranch: 'main', ...input } as PipelineRepositoryCreate);

describe('checkWorkflows (D394)', () => {
	test('reads every workflow file at the ref and reports issues per file', async () => {
		create({ name: 'app', cloneUrl: 'https://github.com/acme/app.git' });
		const result = await core.pipelines.checkWorkflows(owner, 'app', { ref: 'feature/x' });
		expect(result.error).toBeNull();
		expect(result.ref).toBe('feature/x');
		expect(result.files.map((file) => file.file)).toEqual([
			'.yoal/workflows/bad-schema.yml',
			'.yoal/workflows/bad-uses.yml',
			'.yoal/workflows/bad-yaml.yml',
			'.yoal/workflows/good.yml',
		]);
		const byName = Object.fromEntries(result.files.map((file) => [file.file.split('/').pop(), file]));
		expect(byName['good.yml']!.ok).toBe(true);
		expect(byName['bad-uses.yml']!.issues.map((issue) => issue.path)).toContain('jobs.build.steps[0].uses');
		expect(reads.every((read) => read.fullName === 'acme/app' && read.ref === 'feature/x')).toBe(true);
	});

	test('the default branch is used when no ref is given', async () => {
		const result = await core.pipelines.checkWorkflows(owner, 'app');
		expect(result.ref).toBe('main');
	});

	test('a provider error is reported, not thrown', async () => {
		create({ name: 'locked', cloneUrl: 'https://github.com/acme/locked.git' });
		const result = await core.pipelines.checkWorkflows(owner, 'locked');
		expect(result.error).toContain('cannot reach');
		expect(result.files).toEqual([]);
	});

	test('a generic git server cannot be read, but a pasted workflow can be checked', async () => {
		create({ name: 'generic', cloneUrl: 'https://git.example.com/acme/app.git' });
		const read = await core.pipelines.checkWorkflows(owner, 'generic');
		expect(read.error).toContain('yoal workflow lint');
		const pasted = await core.pipelines.checkWorkflows(owner, 'generic', { text: readFileSync(join(FIXTURES, 'bad-uses.yml'), 'utf8') });
		expect(pasted.source).toBe('pasted');
		expect(pasted.files[0]!.ok).toBe(false);
	});

	test('refs that are not a branch, tag or commit are refused', async () => {
		await expect(core.pipelines.checkWorkflows(owner, 'app', { ref: '../etc' })).rejects.toThrow('ref');
	});
});
