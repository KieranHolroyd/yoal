import { describe, expect, test } from 'bun:test';
import {
	ACTIONS,
	GO_TO,
	RECENT,
	TIER,
	buildIndex,
	emptyState,
	groupEntries,
	matchTier,
	normalise,
	resourceEntry,
	searchPalette,
	type PaletteEntry
} from './palette-index.ts';

// The registries import their icons, which are Svelte components `bun test` cannot load. The
// palette's index never touches an icon, so each is replaced by an empty module.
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

function entry(label: string, extra: Partial<PaletteEntry> = {}): PaletteEntry {
	return {
		id: `test:${label}`,
		kind: 'page',
		label,
		href: `/${label.toLowerCase().replace(/\W+/g, '-')}`,
		group: GO_TO,
		context: GO_TO,
		...extra
	};
}

const labels = (entries: PaletteEntry[]) => entries.map((item) => item.label);

describe('ranking', () => {
	test('exact, prefix, word start, substring, keyword, then summary', () => {
		// Listed worst first, so the order below can only come from the tiers.
		const index = [
			entry('Drains', { summary: 'Forward logs to a receiver.' }),
			entry('Activity', { keywords: ['audit logs'] }),
			entry('Catalogs'),
			entry('Server logs'),
			entry('Logs explorer'),
			entry('Logs'),
			entry('Unrelated')
		];
		expect(labels(searchPalette(index, 'logs'))).toEqual([
			'Logs',
			'Logs explorer',
			'Server logs',
			'Catalogs',
			'Activity',
			'Drains'
		]);
		expect(index.map((item) => matchTier(item, 'logs'))).toEqual([
			TIER.summary,
			TIER.keyword,
			TIER.substring,
			TIER.wordStart,
			TIER.prefix,
			TIER.exact,
			null
		]);
	});

	test('ties keep the index order', () => {
		const index = [entry('Alpha node'), entry('Beta node'), entry('Node'), entry('Gamma node')];
		expect(labels(searchPalette(index, 'node'))).toEqual([
			'Node',
			'Alpha node',
			'Beta node',
			'Gamma node'
		]);
	});

	test('every word of the query must match, and the weakest word decides', () => {
		const retention = entry('Log retention & rules', { keywords: ['archive'] });
		const drains = entry('Log drains');
		const index = [drains, retention];
		expect(labels(searchPalette(index, 'log rules'))).toEqual(['Log retention & rules']);
		expect(labels(searchPalette(index, 'log archive'))).toEqual(['Log retention & rules']);
		expect(searchPalette(index, 'log nothing')).toEqual([]);
		// Words may come in any order.
		expect(labels(searchPalette(index, 'drains log'))).toEqual(['Log drains']);
		expect(matchTier(retention, 'log archive')).toBe(TIER.keyword);
		// The query as typed is a prefix of the label, which beats its words taken one by one.
		expect(matchTier(retention, 'log ret')).toBe(TIER.prefix);
	});

	test('case, accents and extra spaces are ignored', () => {
		const index = [entry('Café assets'), entry('Résumé')];
		expect(labels(searchPalette(index, 'CAFE'))).toEqual(['Café assets']);
		expect(labels(searchPalette(index, '  résume  '))).toEqual(['Résumé']);
		expect(labels(searchPalette(index, 'cafe   ASSETS'))).toEqual(['Café assets']);
		expect(normalise('  What’s   NEW ')).toBe("what's new");
	});

	test('a summary word matches only where it begins, a keyword anywhere', () => {
		const item = entry('Disks', {
			summary: 'Where each kind of service keeps its data.',
			keywords: ['rabbitmq']
		});
		expect(matchTier(item, 'serv')).toBe(TIER.summary);
		expect(matchTier(item, 'ervice')).toBeNull();
		expect(matchTier(item, 'mq')).toBe(TIER.keyword);
	});

	test('the context narrows a search, unless the heading already says it', () => {
		const database = resourceEntry({ kind: 'database', name: 'prod', href: '/databases/prod' });
		const project = resourceEntry({ kind: 'project', name: 'prod', href: '/projects/prod' });
		expect(searchPalette([project, database], 'database prod')).toEqual([database]);
		// Every page says "Go to"; typing it should not list them all.
		expect(searchPalette([entry('Overview')], 'go')).toEqual([]);
	});

	test('an empty query matches nothing, and the limit is kept', () => {
		const index = Array.from({ length: 80 }, (_, at) => entry(`Page ${at}`));
		expect(searchPalette(index, '   ')).toEqual([]);
		expect(searchPalette(index, 'page')).toHaveLength(50);
		expect(searchPalette(index, 'page', 5)).toHaveLength(5);
	});
});

describe('resources', () => {
	test('a resource is found by its name and by its second name', () => {
		const shop = resourceEntry({
			kind: 'project',
			name: 'Web shop',
			href: '/projects/shop-eu',
			detail: 'shop-eu'
		});
		expect(shop).toMatchObject({
			id: 'project:/projects/shop-eu',
			group: 'Projects',
			context: 'Project',
			summary: 'shop-eu'
		});
		expect(searchPalette([shop], 'web')).toEqual([shop]);
		expect(searchPalette([shop], 'shop-eu')).toEqual([shop]);
	});

	test('nodes share one address, so their names tell them apart', () => {
		const a = resourceEntry({ kind: 'node', name: 'edge-a', href: '/nodes' });
		const b = resourceEntry({ kind: 'node', name: 'edge-b', href: '/nodes' });
		expect(a.id).toBe('node:edge-a');
		expect(a.id).not.toBe(b.id);
	});

	test('an exact resource name outranks a page that only contains the word', () => {
		const index = [
			entry('Storage'),
			entry('Disks', { keywords: ['storage'] }),
			resourceEntry({
				kind: 'bucket',
				name: 'storage',
				href: '/storage/main/objects?bucket=storage'
			}),
			resourceEntry({ kind: 'project', name: 'storage-api', href: '/projects/storage-api' })
		];
		expect(labels(searchPalette(index, 'storage'))).toEqual([
			'Storage',
			'storage',
			'storage-api',
			'Disks'
		]);
	});
});

describe('grouping', () => {
	test('headings follow their best row, and rows keep their rank', () => {
		const ranked = [
			entry('Disks', { group: 'Platform' }),
			entry('Storage'),
			entry('Network shares', { group: 'Platform' }),
			entry('New storage', { group: ACTIONS })
		];
		expect(groupEntries(ranked).map((group) => [group.heading, labels(group.items)])).toEqual([
			['Platform', ['Disks', 'Network shares']],
			[GO_TO, ['Storage']],
			[ACTIONS, ['New storage']]
		]);
	});

	test('nothing typed lists recents, then the main navigation', () => {
		const index = buildIndex({
			nav: [
				{ id: 'overview', label: 'Overview', href: '/overview' },
				{
					id: 'activity',
					label: 'Activity',
					href: '/activity',
					tabs: [{ label: 'Audit log', href: '/audit' }]
				}
			],
			sections: [
				{
					id: 'members',
					label: 'Members',
					href: '/settings/members',
					summary: '',
					area: 'Settings',
					group: 'Organisation'
				}
			]
		});
		const recent = resourceEntry({ kind: 'project', name: 'shop', href: '/projects/shop' });
		expect(
			emptyState(index, [recent]).map((group) => [group.heading, labels(group.items)])
		).toEqual([
			[RECENT, ['shop']],
			[GO_TO, ['Overview', 'Activity']]
		]);
		// No recents yet: no empty heading.
		expect(emptyState(index, []).map((group) => group.heading)).toEqual([GO_TO]);
	});
});

describe('the index', () => {
	test('pages, their tabs, other pages, sections, then actions', () => {
		const index = buildIndex({
			nav: [
				{
					id: 'activity',
					label: 'Activity',
					href: '/activity',
					tabs: [{ label: 'Audit log', href: '/audit' }]
				},
				{ id: 'nodes', label: 'Nodes', href: '/nodes', keywords: ['machines'] }
			],
			sections: [
				{
					id: 'github',
					label: 'GitHub',
					href: '/settings/github',
					summary: 'The GitHub App.',
					area: 'Settings',
					group: 'Integrations'
				},
				{
					id: 'platform-overview',
					label: 'Overview',
					href: '/platform',
					summary: 'Health.',
					area: 'Platform',
					group: ''
				}
			],
			extras: [
				{
					id: 'action:new-project',
					kind: 'action',
					label: 'New project',
					href: '/new',
					group: ACTIONS,
					context: ACTIONS
				},
				{
					id: 'page:notifications',
					kind: 'page',
					label: 'Notifications',
					href: '/notifications',
					group: GO_TO,
					context: GO_TO
				}
			]
		});
		expect(index.map((item) => [item.id, item.group, item.context])).toEqual([
			['nav:activity', GO_TO, GO_TO],
			['tab:activity:Audit log', GO_TO, 'Activity'],
			['nav:nodes', GO_TO, GO_TO],
			['page:notifications', GO_TO, GO_TO],
			['section:github', 'Settings', 'Settings · Integrations'],
			['section:platform-overview', 'Platform', 'Platform'],
			['action:new-project', ACTIONS, ACTIONS]
		]);
	});

	test('a section that opens a main navigation page is folded into it', () => {
		const extras: PaletteEntry[] = [];
		const index = buildIndex({
			nav: [{ id: 'nodes', label: 'Nodes', href: '/nodes', keywords: ['machines'] }],
			sections: [
				{
					id: 'nodes',
					label: 'Machines',
					href: '/nodes',
					summary: 'The machines in this install.',
					keywords: ['join'],
					area: 'Platform',
					group: 'Fleet'
				}
			],
			extras
		});
		expect(index).toEqual([
			{
				id: 'nav:nodes',
				kind: 'page',
				label: 'Nodes',
				href: '/nodes',
				group: GO_TO,
				context: 'Platform · Fleet',
				summary: 'The machines in this install.',
				keywords: ['machines', 'Machines', 'join'],
				pinned: true
			}
		]);
	});
});

describe('the real registries', async () => {
	const { MAIN_NAV_FOOTER, allMainNavItems } = await import('./main-nav.ts');
	const { AREA_LABELS, GROUP_LABELS, SECTIONS, areaOf, visibleSections } =
		await import('../../settings/_lib/sections.ts');

	// Someone who may see everything; hrefs are the registries' paths.
	const sections = visibleSections({
		owner: true,
		permissions: SECTIONS.flatMap((item) => item.anyPermission ?? []),
		platform: { view: true, administer: true, storage: true, ha: true, updates: true }
	});
	const index = buildIndex({
		nav: allMainNavItems().map((item) => ({
			id: item.id,
			label: item.label,
			href: item.path,
			keywords: item.keywords,
			tabs: item.also?.map((tab) => ({
				label: tab.label,
				href: tab.path,
				keywords: tab.keywords
			}))
		})),
		sections: sections.map((item) => ({
			id: item.id,
			label: item.label,
			href: item.path,
			summary: item.summary,
			keywords: item.keywords,
			area: AREA_LABELS[areaOf(item)],
			group: GROUP_LABELS[item.group]
		}))
	});
	const find = (query: string) => searchPalette(index, query);

	test('every id and every address is listed once', () => {
		const ids = index.map((item) => item.id);
		const hrefs = index.map((item) => item.href);
		expect(new Set(ids).size).toBe(ids.length);
		expect(new Set(hrefs).size).toBe(hrefs.length);
		expect(MAIN_NAV_FOOTER.length).toBeGreaterThan(0);
	});

	test('"storage" finds System › Disks & shares, after the Storage page itself', () => {
		const hits = find('storage');
		expect(hits[0]).toMatchObject({ id: 'nav:storage', label: 'Storage' });
		const disks = hits.find((item) => item.id === 'section:storage');
		expect(disks).toMatchObject({ label: 'Disks & shares', group: 'System' });
		expect(disks?.context.startsWith('System · ')).toBe(true);
	});

	// Every name a page had before D525, and the everyday word for it. People search for what they
	// remember, so a rename that drops the old word fails here.
	test.each([
		['nodes', '/nodes'],
		['cron', '/cron'],
		['registry', '/registry'],
		['user pools', '/user-pools'],
		['overview', '/overview'],
		['pipelines', '/pipelines'],
		['k8s', '/kubernetes'],
		['audit log', '/audit'],
		['updates', '/settings/updates'],
		['platform overview', '/platform'],
		['topology', '/topology'],
		['fleet', '/nodes'],
		['rebalance', '/capacity'],
		['resources', '/resources'],
		['members', '/settings/members'],
		['roles & access', '/settings/access'],
		['access requests', '/settings/access/requests'],
		['service accounts', '/settings/access/service-accounts'],
		['sso', '/settings/sso'],
		['yoal access', '/settings/access-policies'],
		['git providers', '/settings/git'],
		['gitlab', '/settings/git'],
		['github', '/settings/github'],
		['log drains', '/settings/log-drains'],
		['log retention', '/settings/logs'],
		['config export', '/settings/export'],
		['backup targets', '/settings/backup-targets'],
		['maintenance', '/settings/maintenance'],
		['notification preferences', '/settings/notification-preferences'],
		['platform backups', '/settings/backups'],
		['platform roles', '/settings/platform-access'],
		['platform registry', '/settings/platform-registry'],
		['network shares', '/settings/shares'],
		['disks', '/settings/storage'],
		['domains', '/settings/domains'],
		['telemetry', '/settings/telemetry'],
		['metrics export', '/settings/metrics'],
		['clustering', '/settings/clustering'],
		['switches', '/settings/system'],
		['failover', '/settings/high-availability']
	])('searching "%s" finds %s among the first three', (query, href) => {
		expect(
			find(query)
				.slice(0, 3)
				.map((item) => item.href)
		).toContain(href);
	});

	test('a page listed in both registries appears once, with the section’s words', () => {
		for (const [href, id] of [
			['/nodes', 'nav:nodes'],
			['/settings/updates', 'nav:updates']
		]) {
			const pages = index.filter((item) => item.href === href);
			expect(pages.map((item) => item.id)).toEqual([id!]);
			expect(pages[0]?.context.startsWith('System')).toBe(true);
			expect(pages[0]?.summary).toBeTruthy();
		}
	});

	test('a section’s context names its area and group', () => {
		expect(index.find((item) => item.id === 'section:github')?.context).toBe(
			`Settings · ${GROUP_LABELS.integrations}`
		);
	});
});
