import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as z from 'zod';
import { DEFAULT_FEATURES, deploymentViewSchema, encodeCursor, projectViewSchema, secretViewSchema } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import type { DeploymentView } from './deployments.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import type { ProjectView } from './projects.ts';
import type { SecretView } from './secrets.ts';

/**
 * Cursor pagination on the core list services (docs/API.md §Pagination, D341), and the OpenAPI
 * view schemas for views that live in core (D342).
 */
type Documents<View, Schema extends z.ZodType> = View extends z.output<Schema> ? true : false;
const viewChecks: [
	Documents<ProjectView, typeof projectViewSchema>,
	Documents<DeploymentView, typeof deploymentViewSchema>,
	Documents<SecretView, typeof secretViewSchema>,
] = [true, true, true];

const dir = mkdtempSync(join(tmpdir(), 'yoal-pages-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-12-01T10:00:00Z');
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.9.0',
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
		features: { ...DEFAULT_FEATURES },
	},
});
core.cron.resolveHost = async () => ['93.184.216.34'];
core.cron.fetch = async () => new Response('ok');
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Walk every page; returns the ids in order and the number of pages. */
function walk<T extends { id: string }>(read: (cursor: string | null) => { items: T[]; nextCursor: string | null }): { ids: string[]; pages: number } {
	const ids: string[] = [];
	let cursor: string | null = null;
	let pages = 0;
	do {
		const page = read(cursor);
		ids.push(...page.items.map((item) => item.id));
		cursor = page.nextCursor;
		pages += 1;
	} while (cursor && pages < 50);
	return { ids, pages };
}

describe('cursor pagination (D341)', () => {
	test('view schemas match the core views', () => {
		expect(viewChecks.every(Boolean)).toBe(true);
	});

	test('deployments page newest first, stable across same-millisecond ties', async () => {
		const project = await core.projects.create(admin, { slug: 'paged-site', runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
		const row = core.projects.requireRow(admin, project.slug);
		for (let index = 0; index < 5; index += 1) {
			// Two deployments share each millisecond, so the id tie-breaker matters.
			if (index % 2 === 0) clock += 1000;
			await core.deploy.deployFiles(admin, { project: row.slug, files: [{ path: 'index.html', content: `v${index}`, encoding: 'utf8' }], promote: true });
		}
		const all = core.deployments.list(admin, row, { limit: 50 }).map((item) => item.id);
		expect(all).toHaveLength(5);
		const paged = walk((cursor) => {
			const page = core.deployments.page(admin, row, { limit: 2, cursor });
			return { items: page.deployments, nextCursor: page.nextCursor };
		});
		expect(paged).toEqual({ ids: all, pages: 3 });
		// A new deployment arriving between pages does not shift the next page.
		const first = core.deployments.page(admin, row, { limit: 2 });
		clock += 1000;
		await core.deploy.deployFiles(admin, { project: row.slug, files: [{ path: 'index.html', content: 'new', encoding: 'utf8' }], promote: true });
		expect(core.deployments.page(admin, row, { limit: 2, cursor: first.nextCursor }).deployments.map((item) => item.id)).toEqual(all.slice(2, 4));
	});

	test('a malformed cursor or one from another list is a 400 invalid_cursor', async () => {
		const row = core.projects.requireRow(admin, 'paged-site');
		expect(() => core.deployments.page(admin, row, { cursor: 'garbage!' })).toThrow(expect.objectContaining({ code: 'invalid_cursor', status: 400 }));
		expect(() => core.deployments.page(admin, row, { cursor: encodeCursor('builds', [1, 'x']) })).toThrow(
			expect.objectContaining({ code: 'invalid_cursor' }),
		);
	});

	test('cron runs page by (created_at, rowid)', () => {
		core.cron.create(admin, { name: 'paged', schedule: '@hourly', target: { type: 'http', url: 'https://example.com/x' } });
		for (let index = 0; index < 5; index += 1) core.cron.run(admin, 'paged');
		const all = core.cron.runs(admin, 'paged', { limit: 50 }).map((run) => run.id);
		expect(all).toHaveLength(5);
		const paged = walk((cursor) => {
			const page = core.cron.runsPage(admin, 'paged', { limit: 2, cursor });
			return { items: page.runs, nextCursor: page.nextCursor };
		});
		expect(paged).toEqual({ ids: all, pages: 3 });
		expect(core.cron.runsPage(admin, 'paged', { limit: 5 }).nextCursor).toBeNull();
	});
});
