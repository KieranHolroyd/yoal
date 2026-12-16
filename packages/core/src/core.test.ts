import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-core-'));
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
const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('projects', () => {
	test('creates a project and reserves the slug', async () => {
		const project = await core.projects.create(principal, {
			name: 'Blog',
			slug: 'blog',
			runtime: 'static',
			placement: 'edge',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		expect(project.slug).toBe('blog');
		expect(project.productionUrl).toBe('https://blog.sites.test');
		expect(project.previewPattern).toContain('blog--<id>.sites.test');
	});
});

describe('deploy pipeline', () => {
	let edgeToken = '';

	test('deploys inline files, creates a release and promotes', async () => {
		const project = core.projects.requireRow(principal, 'blog');
		const deployment = await core.uploads.deployInline(
			principal,
			project,
			[
				file('index.html', '<h1>Hello</h1>'),
				file('about.html', '<h1>About</h1>'),
				file('_redirects', '/old /new 301\n'),
				file('yoal.json', JSON.stringify({ spa: false, notFound: '/404.html' })),
				file('404.html', '<h1>Not found</h1>'),
			],
			{ promote: true },
		);
		expect(deployment.release.sha256).toHaveLength(64);
		expect(deployment.release.fileCount).toBe(5);
		expect(deployment.previewUrl).toMatch(/^https:\/\/blog--[a-z0-9]{10}\.sites\.test$/);
		expect(deployment.isProduction).toBe(true);

		const row = core.projects.requireRow(principal, 'blog');
		expect(row.productionDeploymentId).toBe(deployment.id);
		expect(await store.exists(`releases/${deployment.release.sha256}.zip`)).toBe(true);
	});

	test('builds desired state with production and preview routes', async () => {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, 'edge').token, name: 'edge' });
		edgeToken = node.token;
		const state = await core.nodes.desiredState(node.token);
		const hosts = state.routes.map((route) => route.host);
		expect(hosts).toContain('blog.sites.test');
		expect(hosts.some((host) => /^blog--[a-z0-9]{10}\.sites\.test$/.test(host))).toBe(true);
		expect(state.releases[0]?.url).toStartWith('https://control.test/api/objects/releases/');
		expect(state.routes.find((route) => route.host === 'blog.sites.test')?.redirects).toEqual([
			{ from: '/old', to: '/new', status: 301 },
		]);
		expect(state.routes.every((route) => route.upstream === null)).toBe(true);
	});

	test('a suspended org serves nothing and deploys nothing until it is unsuspended (docs/ORGANISATIONS.md O10)', async () => {
		const hosts = async () => (await core.nodes.desiredState(edgeToken)).routes.map((route) => route.host);
		opened.sqlite.run("INSERT INTO org_state (org_id, status, updated_at) VALUES ('org_1', 'suspended', 1)");
		clock += 10_000; // past the status cache
		expect(await hosts()).not.toContain('blog.sites.test');
		const project = core.projects.requireRow(principal, 'blog');
		await expect(core.uploads.deployInline(principal, project, [file('index.html', '<h1>Again</h1>')], { promote: true })).rejects.toMatchObject({
			code: 'org_suspended',
		});
		// Reads still work, so the owner can see and export what they have.
		expect(core.projects.requireRow(principal, 'blog').slug).toBe('blog');
		opened.sqlite.run("DELETE FROM org_state WHERE org_id = 'org_1'");
		clock += 10_000;
		expect(await hosts()).toContain('blog.sites.test');
	});
});

describe('site access tokens and share-link sessions', () => {
	const decode = (token: string) =>
		JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()) as Record<string, unknown>;

	test('callback tokens are one-time and live 60 s; the session expiry travels separately', async () => {
		const project = core.projects.requireRow(principal, 'blog');
		const link = await core.access.createShareLink(principal, project, { sessionTtlSeconds: 7200 });
		const raw = new URL(link.url!).searchParams.get('_yoal_share')!;
		const visit = core.access.shareAccess(raw, { ip: '9.9.9.9', userAgent: 'token-test' });
		const claims = decode(visit.token);
		const now = Math.floor(clock / 1000);
		expect(claims.exp).toBe(now + 60);
		expect(claims.sexp).toBe(now + 7200);
		expect(typeof claims.jti).toBe('string');
		expect(Date.parse(visit.expiresAt)).toBe((now + 7200) * 1000);
		const again = core.access.shareAccess(raw, { ip: '9.9.9.9', userAgent: 'token-test' });
		expect(decode(again.token).jti).not.toBe(claims.jti);
	});

	test('a new link expires in 7 days unless "never" is asked for (D488)', async () => {
		const project = core.projects.requireRow(principal, 'blog');
		const link = await core.access.createShareLink(principal, project, {});
		expect(Date.parse(link.expiresAt!)).toBe(clock + 7 * 24 * 60 * 60 * 1000);
		const forever = await core.access.createShareLink(principal, project, { neverExpires: true });
		expect(forever.expiresAt).toBeNull();
		const explicit = new Date(clock + 60_000).toISOString();
		const dated = await core.access.createShareLink(principal, project, { expiresAt: explicit, neverExpires: true });
		expect(dated.expiresAt).toBe(explicit);
	});

	test('an email allow list matches case-insensitively (bug #34)', async () => {
		const project = core.projects.requireRow(principal, 'blog');
		const link = await core.access.createShareLink(principal, project, { allowedEmails: ['Alice@Example.com'] });
		const raw = new URL(link.url!).searchParams.get('_yoal_share')!;
		const visitor = { ip: '9.9.9.9', userAgent: 'allow-list-test' };
		expect(core.access.shareAccess(raw, { ...visitor, email: 'alice@example.com' }).token).toEqual(expect.any(String));
		expect(core.access.shareAccess(raw, { ...visitor, email: 'ALICE@example.com' }).token).toEqual(expect.any(String));
		expect(() => core.access.shareAccess(raw, { ...visitor, email: 'bob@example.com' })).toThrow(/restricted to specific email/);
	});

	test('revoking an already-revoked link keeps its original revoked_at', async () => {
		const project = core.projects.requireRow(principal, 'blog');
		const link = await core.access.createShareLink(principal, project, { neverExpires: true });
		const firstAt = clock;
		await core.access.revokeShareLink(principal, project, link.id);
		const firstRevocation = core.access.revocations().find((r) => r.id === link.id);
		expect(firstRevocation?.revokedAt).toBe(new Date(firstAt).toISOString());
		clock += 60_000;
		await core.access.revokeShareLink(principal, project, link.id);
		const again = core.access.revocations().find((r) => r.id === link.id);
		expect(again?.revokedAt).toBe(new Date(firstAt).toISOString());
	});
});
