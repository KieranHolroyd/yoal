import {
	isResourceKind,
	resourceEntry,
	type PaletteEntry,
	type PaletteResourceKind
} from './palette-index.js';

/**
 * The palette's "Recent" list: the last few destinations a person opened, per user, organisation
 * and browser. Storage can be blocked, full or hold something else's JSON; each of those just means no
 * recents, so every read and write is guarded.
 */

export const RECENTS_LIMIT = 6;

type Store = Pick<Storage, 'getItem' | 'setItem'>;

/** Looked up on each call: merely touching `localStorage` throws where storage is blocked. */
const browserStore = (): Store => localStorage;

/** Per person and per organisation: most of what a list names belongs to one organisation. */
export function recentsKey(userId: string, orgId: string): string {
	return `yoal.palette.recents.${userId}.${orgId}`;
}

const KINDS = new Set(['page', 'section', 'action']);

function text(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

/** A stored row is only trusted as far as its shape: an in-app path and the fields a row draws. */
function revive(value: unknown): PaletteEntry | null {
	if (!value || typeof value !== 'object') return null;
	const row = value as Record<string, unknown>;
	if (!text(row.id) || !text(row.label) || !text(row.href) || !text(row.kind)) return null;
	if (!KINDS.has(row.kind) && !isResourceKind(row.kind)) return null;
	// `//host` and `/\host` leave the site.
	if (!row.href.startsWith('/') || /^\/[/\\]/.test(row.href)) return null;
	return {
		id: row.id,
		kind: row.kind as PaletteEntry['kind'],
		label: row.label,
		href: row.href,
		group: text(row.group) ? row.group : '',
		context: text(row.context) ? row.context : '',
		...(text(row.summary) ? { summary: row.summary } : {})
	};
}

export function readRecents(key: string, store: () => Store = browserStore): PaletteEntry[] {
	try {
		const raw = store().getItem(key);
		const list: unknown = raw ? JSON.parse(raw) : [];
		if (!Array.isArray(list)) return [];
		return list.flatMap((row) => revive(row) ?? []).slice(0, RECENTS_LIMIT);
	} catch {
		return [];
	}
}

export function writeRecents(
	key: string,
	recents: PaletteEntry[],
	store: () => Store = browserStore
): void {
	try {
		store().setItem(key, JSON.stringify(recents));
	} catch {
		// Private mode or quota: no recents next time.
	}
}

/** `entry` first, without its earlier visit, capped. Keywords are not stored. */
export function pushRecent(recents: PaletteEntry[], entry: PaletteEntry): PaletteEntry[] {
	const { id, kind, label, href, group, context, summary } = entry;
	return [
		{ id, kind, label, href, group, context, ...(summary ? { summary } : {}) },
		...recents.filter((other) => other.id !== id)
	].slice(0, RECENTS_LIMIT);
}

/**
 * Stored recents as they should be listed now. A row takes its current name and address from the
 * index. A page or section the viewer can no longer open is dropped; a resource is dropped only
 * once the whole resource list is known and it is not in it (deleted, or its feature turned off).
 */
export function currentRecents(
	recents: PaletteEntry[],
	index: PaletteEntry[],
	resourcesKnown: boolean
): PaletteEntry[] {
	const byId = new Map(index.map((entry) => [entry.id, entry]));
	return recents.flatMap((stored) => {
		const current = byId.get(stored.id);
		if (current) return current;
		return isResourceKind(stored.kind) && !resourcesKnown ? stored : [];
	});
}

/** The first path segment of each resource's own pages. Nodes share one page, so they have none. */
const RESOURCE_AREAS: Record<string, PaletteResourceKind> = {
	projects: 'project',
	functions: 'function',
	databases: 'database',
	storage: 'storage',
	brokers: 'queue',
	kubernetes: 'cluster'
};

/**
 * The destination a visited URL counts as, or null for a page the palette does not list.
 *
 * A resource's pages (`/projects/foo/…`) count as the resource, named by the URL until the index
 * knows its real name. Anything else must be a listed page or section's own address.
 */
export function destinationForPath(pathname: string, index: PaletteEntry[]): PaletteEntry | null {
	const [, area, segment] = pathname.split('/');
	const kind = area ? RESOURCE_AREAS[area] : undefined;
	// `/functions/new` is a page, not a function called "new".
	if (kind && segment && segment !== 'new') {
		let name = segment;
		try {
			name = decodeURIComponent(segment);
		} catch {
			// Not valid percent-encoding: show it as typed.
		}
		const entry = resourceEntry({ kind, name, href: `/${area}/${segment}` });
		return index.find((other) => other.id === entry.id) ?? entry;
	}
	return index.find((entry) => entry.href === pathname && !isResourceKind(entry.kind)) ?? null;
}
