import { describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isUsagePageKey, usagePageKeys } from '@yoal/contracts';

// See `palette-index.test.ts`: the registries import icons `bun test` cannot load.
Bun.plugin({
	name: 'lucide-icons',
	setup(build) {
		build.onResolve({ filter: /^@lucide\/svelte\/icons\// }, (args) => ({
			path: args.path,
			namespace: 'icon-stub'
		}));
		build.onLoad({ filter: /.*/, namespace: 'icon-stub' }, () => ({
			exports: { default: {} },
			loader: 'object'
		}));
	}
});

const { countedLabel, countedPage, menuPages, openingAfter, placeOf } =
	await import('./page-openings.ts');
const { allMainNavItems } = await import('./main-nav.ts');
const { SECTIONS } = await import('../../settings/_lib/sections.ts');

const key = (route: string) => countedPage(`/(dashboard)${route}`)?.key ?? null;
const place = (route: string, params: Record<string, string> = {}) =>
	placeOf(`/(dashboard)${route}`, params);

const opened = (from: ReturnType<typeof place>, to: ReturnType<typeof place>, reloaded = false) =>
	openingAfter(from, to, { reloaded });

describe('every menu entry has a count', () => {
	// If this fails: a menu entry was added. Give it a key in `usagePageKeys`
	// (packages/contracts/src/usage-analytics.ts). The collector has to know the key first.
	test('and its key is in the shared list', () => {
		const missing = menuPages()
			.filter((page) => !isUsagePageKey(page.key))
			.map((page) => page.key);
		expect(missing).toEqual([]);
	});

	test('its own address counts as it', () => {
		for (const page of menuPages())
			expect([page.route, key(page.route)]).toEqual([page.route, page.key]);
	});

	test('no entry of either registry is left out', () => {
		for (const item of allMainNavItems()) {
			expect(key(item.path)).not.toBeNull();
			for (const tab of item.also ?? []) expect(key(tab.path)).not.toBeNull();
		}
		for (const section of SECTIONS) expect(key(section.path)).not.toBeNull();
	});
});

describe('route to key', () => {
	test('ids that differ from the address', () => {
		expect(key('/settings')).toBe('settings.general');
		expect(key('/settings/platform')).toBe('settings.platform-settings');
		expect(key('/email/server')).toBe('settings.email');
		expect(key('/storage')).toBe('storage');
		expect(key('/settings/storage')).toBe('settings.storage');
	});

	test('a page in both registries is one page', () => {
		expect(key('/nodes')).toBe('nodes');
		expect(key('/platform')).toBe('platform');
	});

	test('tabs with a key of their own', () => {
		expect(key('/audit')).toBe('audit');
		expect(key('/topology')).toBe('topology');
		expect(key('/settings/metrics')).toBe('settings.metrics');
		expect(key('/settings/system')).toBe('settings.system');
	});

	test('one thing’s page is not its list, and a deployment is not its project', () => {
		expect(key('/projects/[slug]')).toBe('project');
		expect(key('/projects/[slug]/deployments/[id]')).toBe('deployment');
		expect(key('/functions/[slug]/deployments/[id]')).toBe('deployment');
		expect(key('/databases/[name]/studio')).toBe('database');
		expect(key('/storage/[name]/objects')).toBe('storage-instance');
		expect(key('/brokers/[name]/logs')).toBe('broker');
		expect(key('/kubernetes/[name]')).toBe('cluster');
	});

	// Only the mapping: the two pages arrive with the menu redesign.
	test('pages split out of Roles & access have their own key; the longest match wins', () => {
		expect(key('/settings/access')).toBe('settings.access');
		expect(key('/settings/access/requests')).toBe('settings.access-requests');
		expect(key('/settings/access/service-accounts')).toBe('settings.service-accounts');
		expect(key('/settings/access/service-accounts/[id]')).toBe('settings.service-accounts');
		expect(key('/settings/access/anything-else')).toBe('settings.access');
		expect(opened(place('/settings/access'), place('/settings/access/requests'))).toBe(
			'settings.access-requests'
		);
	});

	test('a page below an entry counts as the entry', () => {
		expect(key('/functions/new')).toBe('functions');
		expect(key('/new/[template]')).toBe('new');
		expect(key('/ai/keys')).toBe('ai');
		expect(key('/docs/[...slug]')).toBe('docs');
		expect(key('/settings/maintenance/operations/[id]')).toBe('settings.maintenance');
	});

	test('anything else is not counted', () => {
		expect(key('/cloud-shell')).toBeNull();
		expect(key('/whats-new')).toBeNull();
		expect(key('/settings/something-new')).toBeNull();
		expect(countedPage('/login')).toBeNull();
		expect(countedPage(null)).toBeNull();
	});

	test('every counted route is a real page', () => {
		const dashboard = join(import.meta.dir, '../..');
		for (const route of [
			...menuPages().map((page) => page.route),
			'/new',
			'/notifications',
			'/projects/[slug]',
			'/projects/[slug]/deployments/[id]',
			'/functions/[slug]',
			'/functions/[slug]/deployments/[id]',
			'/databases/[name]',
			'/storage/[name]',
			'/brokers/[name]',
			'/kubernetes/[name]'
		]) {
			// `/docs` is drawn by `/docs/[...slug]`.
			const files = [`${route}/+page.svelte`, `${route}/[...slug]/+page.svelte`];
			expect([route, files.some((file) => existsSync(join(dashboard, file)))]).toEqual([
				route,
				true
			]);
		}
	});

	test('every key but the ones without a page yet has a label', () => {
		const unnamed = usagePageKeys.filter((page) => countedLabel(page).label === page);
		// `node` has no page; `settings.platform-registry` gets one with the menu that lists it.
		expect(
			unnamed.filter((page) => page !== 'node' && page !== 'settings.platform-registry')
		).toEqual([]);
	});
});

describe('what counts as an opening', () => {
	test('arriving at a page, from outside or from another page', () => {
		expect(opened(null, place('/projects'))).toBe('projects');
		expect(opened(place('/projects'), place('/logs'))).toBe('logs');
		expect(opened(place('/projects'), place('/projects/[slug]', { slug: 'shop' }))).toBe('project');
	});

	test('another project is another opening; the same one is not', () => {
		const shop = place('/projects/[slug]', { slug: 'shop' });
		expect(opened(shop, place('/projects/[slug]', { slug: 'blog' }))).toBe('project');
		expect(opened(shop, place('/projects/[slug]', { slug: 'shop' }))).toBeNull();
	});

	test('tabs without a key of their own, filters and pages below are not', () => {
		const orders = { name: 'orders' };
		expect(
			opened(place('/databases/[name]', orders), place('/databases/[name]/logs', orders))
		).toBeNull();
		expect(opened(place('/ai'), place('/ai/keys'))).toBeNull();
		expect(
			opened(place('/docs/[...slug]', { slug: 'a' }), place('/docs/[...slug]', { slug: 'b' }))
		).toBeNull();
	});

	test('tabs with a key of their own are', () => {
		expect(opened(place('/activity'), place('/audit'))).toBe('audit');
		expect(opened(place('/nodes'), place('/capacity'))).toBe('capacity');
	});

	test('a reload and an uncounted page are not', () => {
		expect(opened(null, place('/projects'), true)).toBeNull();
		expect(opened(place('/projects'), place('/cloud-shell'))).toBeNull();
	});
});
