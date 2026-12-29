import { describe, expect, test } from 'bun:test';
import { GO_TO, resourceEntry, type PaletteEntry } from './palette-index.ts';
import {
	RECENTS_LIMIT,
	currentRecents,
	destinationForPath,
	pushRecent,
	readRecents,
	recentsKey,
	writeRecents
} from './palette-recents.ts';

function page(id: string, href = `/${id}`): PaletteEntry {
	return { id: `nav:${id}`, kind: 'page', label: id, href, group: GO_TO, context: GO_TO };
}

/** A working store, like `localStorage` for one test. */
function memory(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial));
	const store = {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => void values.set(key, value)
	};
	return { values, store: () => store };
}

const key = recentsKey('user_1', 'org_a');

const blocked = () => {
	throw new DOMException('The operation is insecure.', 'SecurityError');
};

describe('recents', () => {
	test('the newest comes first, a repeat moves up, and six are kept', () => {
		let recents: PaletteEntry[] = [];
		for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) recents = pushRecent(recents, page(id));
		expect(recents.map((item) => item.label)).toEqual(['g', 'f', 'e', 'd', 'c', 'b']);
		expect(recents).toHaveLength(RECENTS_LIMIT);
		recents = pushRecent(recents, page('d'));
		expect(recents.map((item) => item.label)).toEqual(['d', 'g', 'f', 'e', 'c', 'b']);
	});

	test('search words are not stored', () => {
		const [stored] = pushRecent([], { ...page('a'), keywords: ['x'], pinned: true });
		expect(stored).toEqual(page('a'));
	});

	test('each person has their own list in each organisation', () => {
		const { values, store } = memory();
		const mine = recentsKey('user_1', 'org_a');
		writeRecents(mine, [page('a')], store);
		expect([...values.keys()]).toEqual([mine]);
		expect(mine).toContain('user_1');
		expect(mine).toContain('org_a');
		expect(readRecents(mine, store)).toEqual([page('a')]);
		expect(readRecents(recentsKey('user_2', 'org_a'), store)).toEqual([]);
		expect(readRecents(recentsKey('user_1', 'org_b'), store)).toEqual([]);
	});

	test('a blocked store means no recents, not an error', () => {
		expect(readRecents(key, blocked)).toEqual([]);
		expect(() => writeRecents(key, [page('a')], blocked)).not.toThrow();
		const full = () => ({
			getItem: () => null,
			setItem: () => {
				throw new DOMException('Quota exceeded.', 'QuotaExceededError');
			}
		});
		expect(() => writeRecents(key, [page('a')], full)).not.toThrow();
	});

	test('anything that is not a list of in-app destinations is ignored', () => {
		const stored = (value: unknown) =>
			memory({ [key]: typeof value === 'string' ? value : JSON.stringify(value) }).store;
		expect(readRecents(key, stored('{not json'))).toEqual([]);
		expect(readRecents(key, stored({ id: 'nav:a' }))).toEqual([]);
		expect(
			readRecents(
				key,
				stored([
					page('a'),
					null,
					'text',
					{ ...page('b'), href: 'https://example.com/' },
					{ ...page('c'), href: '//example.com/' },
					{ ...page('c'), href: '/\\example.com/' },
					{ ...page('d'), kind: 'something' },
					{ ...page('e'), label: 7 }
				])
			)
		).toEqual([page('a')]);
		expect(
			readRecents(key, stored(Array.from({ length: 9 }, (_, at) => page(`p${at}`))))
		).toHaveLength(RECENTS_LIMIT);
	});
});

describe('recents against the current index', () => {
	const members = { ...page('members'), id: 'section:members', kind: 'section' as const };
	const shop = resourceEntry({ kind: 'project', name: 'shop', href: '/projects/shop' });

	test('a row takes its current name', () => {
		const renamed = { ...members, label: 'People' };
		expect(currentRecents([members], [renamed], false)).toEqual([renamed]);
	});

	test('a page the viewer can no longer open is dropped', () => {
		expect(currentRecents([members, page('logs')], [page('logs')], false)).toEqual([page('logs')]);
	});

	test('a resource stays until the whole list is known and it is not there', () => {
		expect(currentRecents([shop], [], false)).toEqual([shop]);
		expect(currentRecents([shop], [], true)).toEqual([]);
		const named = { ...shop, label: 'Web shop' };
		expect(currentRecents([shop], [named], true)).toEqual([named]);
	});
});

describe('visited pages', () => {
	const shop = resourceEntry({
		kind: 'project',
		name: 'Web shop',
		href: '/projects/shop',
		detail: 'shop'
	});
	const index: PaletteEntry[] = [
		page('projects'),
		page('settings'),
		{ ...page('members', '/settings/members'), id: 'section:members', kind: 'section' },
		{ ...page('new-database', '/databases?new=1'), id: 'action:new-database', kind: 'action' },
		shop,
		resourceEntry({ kind: 'node', name: 'edge-a', href: '/nodes' })
	];

	test('a listed page or section counts as itself', () => {
		expect(destinationForPath('/projects', index)?.id).toBe('nav:projects');
		expect(destinationForPath('/settings/members', index)?.id).toBe('section:members');
	});

	test('a resource’s pages count as the resource', () => {
		expect(destinationForPath('/projects/shop', index)).toBe(shop);
		expect(destinationForPath('/projects/shop/deployments/dep_1', index)).toBe(shop);
	});

	test('a resource the index has not loaded is named by its address', () => {
		expect(destinationForPath('/databases/orders%20eu/studio', [])).toMatchObject({
			id: 'database:/databases/orders%20eu',
			kind: 'database',
			label: 'orders eu',
			href: '/databases/orders%20eu',
			context: 'Database'
		});
		expect(destinationForPath('/brokers/events', [])?.kind).toBe('queue');
		expect(destinationForPath('/kubernetes/lab', [])?.kind).toBe('cluster');
		expect(destinationForPath('/storage/%E0%A4%A', [])?.label).toBe('%E0%A4%A');
	});

	test('pages the palette does not list are not destinations', () => {
		expect(destinationForPath('/functions/new', index)).toBeNull();
		expect(destinationForPath('/settings/unknown', index)).toBeNull();
		expect(destinationForPath('/logs/abc', index)).toBeNull();
		// The Servers page is a page; it is never mistaken for one of the nodes that link to it.
		expect(destinationForPath('/nodes', index)).toBeNull();
	});
});
