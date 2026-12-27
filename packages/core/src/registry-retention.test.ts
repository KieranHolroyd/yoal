import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/**
 * Registry retention (D395, D396) against a fake zot whose tags carry creation dates: settings,
 * per-repository overrides, zot's keep floor and the dry-run preview a prune would follow.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-12-16T00:00:00Z');
const digest = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const TAGS: Record<string, { digest: string; age: number }> = {
	latest: { digest: digest(1), age: 1 },
	'v3': { digest: digest(1), age: 1 },
	'v2': { digest: digest(2), age: 40 },
	'v1': { digest: digest(3), age: 200 },
	'pr-9': { digest: digest(4), age: 20 },
	'pr-10': { digest: digest(5), age: 2 },
	'old-but-deployed': { digest: digest(6), age: 300 },
};
const deletes: string[] = [];
let failDeleteOf: string | null = null;
const registryFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
	const url = String(input instanceof Request ? input.url : input);
	const tags = /\/v2\/(.+)\/tags\/list$/.exec(url);
	if (tags) return Response.json({ name: tags[1], tags: [...Object.keys(TAGS), 'yoal-d-dep_1'] });
	const manifest = /\/v2\/.+\/manifests\/(.+)$/.exec(url);
	if (manifest) {
		const tag = decodeURIComponent(manifest[1]!);
		if ((init.method ?? 'GET') === 'DELETE') {
			if (tag === failDeleteOf) return new Response(null, { status: 500 });
			deletes.push(tag);
			return new Response(null, { status: 202 });
		}
		const entry = TAGS[tag];
		if (!entry) return new Response(null, { status: 404 });
		return Response.json(
			{ annotations: { 'org.opencontainers.image.created': new Date(NOW - entry.age * DAY).toISOString() }, layers: [{ size: 1000 }] },
			{ headers: { 'Docker-Content-Digest': entry.digest } },
		);
	}
	return new Response(null, { status: 404 });
}) as typeof fetch;

const dir = mkdtempSync(join(tmpdir(), 'yoal-retention-'));
const opened = createDb({ path: ':memory:' });
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		now: () => NOW,
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		features: DEFAULT_FEATURES,
		registryFetch,
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_a', role: 'owner', platformAdmin: true });
const outsider = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_b', role: 'owner' });
let workerId = '';

beforeAll(() => {
	opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT)');
	opened.sqlite.run(`INSERT INTO organization (id, name, slug) VALUES ('org_a', 'Acme', 'acme'), ('org_b', 'Other', 'other')`);
	workerId = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'worker').token, name: 'homelab' }).nodeId;
	core.registry.update(admin, { enabled: true, node: 'homelab', keepTags: 2 });
	opened.sqlite.run(
		"INSERT INTO registry_repositories (id, org_id, name, pushes, created_by, created_at, bytes) VALUES ('rr_1', 'org_a', 'acme/shop', 1, 'user_1', ?, 0)",
		[NOW],
	);
	opened.sqlite.run("INSERT INTO registry_pins (deployment_id, repository, digest, created_at) VALUES ('dep_1', 'acme/shop', ?, ?)", [digest(6), NOW]);
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const registrySpec = () => core.registry.desiredForNode(workerId)[0]!.registry!;

describe('registry retention', () => {
	test('platform keepDays and rules are saved and shown', () => {
		const view = core.registry.update(admin, { keepDays: 30, retentionRules: [{ pattern: 'pr-*', action: 'expire', days: 14 }] });
		expect(view.keepDays).toBe(30);
		expect(view.retentionRules).toEqual([{ pattern: 'pr-*', action: 'expire', days: 14 }]);
		// zot learns only keep criteria: the expire rule is Yoal's alone.
		expect(registrySpec()).toMatchObject({ keepTags: 2, retention: { keepDays: 30, keep: [] } });
	});

	test('the preview follows the rules and never deletes a deployed digest', async () => {
		const preview = await core.registry.retentionPreview(admin, 'acme/shop');
		const verdict = Object.fromEntries(preview.decisions.map((entry) => [entry.tag, entry.delete ? 'delete' : entry.reason]));
		expect(verdict).toEqual({
			latest: 'protected',
			v3: 'newest',
			'pr-10': 'younger', // keepTags 2 is latest and v3
			'pr-9': 'delete', // expire pr-* 14
			v2: 'delete', // older than keepDays 30
			v1: 'delete',
			'old-but-deployed': 'protected',
		});
		expect(preview.deleteCount).toBe(3);
		expect(preview.deleteBytes).toBe(3000);
		expect(deletes).toEqual([]);
	});

	test('a repository override wins and widens zot’s floor', async () => {
		const view = core.registry.setRepositoryRetention(admin, 'acme/shop', {
			keepTags: 5,
			rules: [{ pattern: 'v1', action: 'keep', days: null }],
		});
		expect(view.retention).toEqual({ keepTags: 5, rules: [{ pattern: 'v1', action: 'keep', days: null }] });
		expect(registrySpec()).toMatchObject({ keepTags: 5, retention: { keepDays: 30, keep: [{ pattern: '^v1$', days: null }] } });
		const preview = await core.registry.retentionPreview(admin, 'acme/shop');
		const deleted = preview.decisions.filter((entry) => entry.delete).map((entry) => entry.tag);
		// keepTags 5 keeps v2 and pr-9 by count; the platform's expire rule still removes pr-9.
		expect(deleted).toEqual(['pr-9']);
		core.registry.setRepositoryRetention(admin, 'acme/shop', null);
		expect(core.registry.repository(admin, 'acme/shop').retention).toBeNull();
		expect(registrySpec().keepTags).toBe(2);
	});

	test('another org cannot read or change the repository', async () => {
		expect(() => core.registry.setRepositoryRetention(outsider, 'acme/shop', { keepTags: 1 })).toThrow();
		await expect(core.registry.retentionPreview(outsider, 'acme/shop')).rejects.toThrow();
	});
});

describe('deleting a repository', () => {
	const viewer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_a', role: 'viewer' });
	const rows = (table: string, column: string) =>
		opened.sqlite.query(`SELECT * FROM ${table} WHERE ${column} = 'acme/shop'`).all().length;
	const useImage = (image: string) => {
		opened.sqlite.run('DELETE FROM workloads');
		opened.sqlite.run(
			"INSERT INTO workloads (id, org_id, project_id, deployment_id, runtime, spec_json, memory_mb, created_at, updated_at) VALUES ('wl_1', 'org_a', ?, 'dep_1', 'container', ?, 256, ?, ?)",
			[projectId, JSON.stringify({ image }), NOW, NOW],
		);
	};
	let projectId = '';

	beforeAll(async () => {
		projectId = (
			await core.projects.create(admin, {
				name: 'web',
				slug: 'web',
				runtime: 'container',
				placement: 'auto',
				productionAccess: 'public',
				previewAccess: 'platform',
			})
		).id;
	});

	test('needs image:delete in the same org', async () => {
		await expect(core.registry.deleteRepository(outsider, 'acme/shop')).rejects.toThrow();
		await expect(core.registry.deleteRepository(viewer, 'acme/shop')).rejects.toThrow(/image:delete/);
		expect(deletes).toEqual([]);
	});

	test('is refused while a project uses an image from it', async () => {
		useImage(`${core.registry.host()}/acme/shop:latest@${digest(1)}`);
		await expect(core.registry.deleteRepository(admin, 'acme/shop')).rejects.toThrow(/used by web/);
		expect(deletes).toEqual([]);
		expect(rows('registry_repositories', 'name')).toBe(1);
	});

	test('a registry failure keeps the repository, and a retry removes tags, pins and row', async () => {
		// A longer name is another repository.
		useImage(`${core.registry.host()}/acme/shop-admin:latest`);
		failDeleteOf = 'v1';
		await expect(core.registry.deleteRepository(admin, 'acme/shop')).rejects.toThrow(/500/);
		expect(rows('registry_repositories', 'name')).toBe(1);
		failDeleteOf = null;
		deletes.length = 0;
		expect(await core.registry.deleteRepository(admin, 'acme/shop')).toBe(Object.keys(TAGS).length + 1);
		expect(deletes).toContain('yoal-d-dep_1');
		expect(rows('registry_repositories', 'name')).toBe(0);
		expect(rows('registry_pins', 'repository')).toBe(0);
	});
});
