/**
 * The command palette's index and ranking (D317).
 *
 * Plain data in, plain data out: no Svelte and no icons, so `bun test` runs it and the resource
 * endpoint shares its types. The component resolves hrefs and picks icons; this file decides what
 * is listed, what a query matches and in which order.
 */

export const RESOURCE_KINDS = [
	'project',
	'function',
	'database',
	'storage',
	'bucket',
	'queue',
	'cluster',
	'node'
] as const;
export type PaletteResourceKind = (typeof RESOURCE_KINDS)[number];

export type PaletteKind = 'page' | 'section' | 'action' | PaletteResourceKind;

/** One named thing the viewer may open, as the resource endpoint returns it. */
export interface PaletteResource {
	kind: PaletteResourceKind;
	name: string;
	href: string;
	/** A second name people search by: a project's slug, a database's engine, a bucket's storage. */
	detail?: string;
}

/** The resource endpoint's answer. */
export interface PaletteResources {
	resources: PaletteResource[];
	/** A kind hit the cap, so a name missing here may still exist. */
	truncated: boolean;
}

export interface PaletteEntry {
	/** Stable across renames: recents are matched by it. */
	id: string;
	kind: PaletteKind;
	label: string;
	/** Ready to navigate to: resolved by the component, or built by the server. */
	href: string;
	/** The heading the entry is listed under. */
	group: string;
	/** Where it lives, shown beside the label wherever the heading does not already say it. */
	context: string;
	/** The secondary line. */
	summary?: string;
	/** Words people search for that the label does not contain (old names included). */
	keywords?: string[];
	/** Listed when nothing is typed: the main navigation. */
	pinned?: true;
}

export interface PaletteGroup {
	heading: string;
	items: PaletteEntry[];
}

/** Main navigation entries the viewer sees, hrefs resolved. */
export interface PalettePageSource {
	id: string;
	label: string;
	href: string;
	keywords?: string[];
	/** Pages shown as tabs of this one (Audit log under Activity). */
	tabs?: Array<{ label: string; href: string; keywords?: string[] }>;
}

/** A Settings or System section the viewer may open. */
export interface PaletteSectionSource {
	id: string;
	label: string;
	href: string;
	summary: string;
	keywords?: string[];
	/** "Settings" or "System". */
	area: string;
	/** The group's label; empty for a group that has none (System's overview). */
	group: string;
}

export interface PaletteSources {
	nav: PalettePageSource[];
	sections: PaletteSectionSource[];
	/** Pages outside both registries, and shortcuts into flows that already exist. */
	extras?: PaletteEntry[];
}

export const GO_TO = 'Go to';
export const ACTIONS = 'Actions';
export const RECENT = 'Recent';

const RESOURCE_LABELS: Record<PaletteResourceKind, { one: string; many: string }> = {
	project: { one: 'Project', many: 'Projects' },
	function: { one: 'Function', many: 'Functions' },
	database: { one: 'Database', many: 'Databases' },
	storage: { one: 'Storage', many: 'Storage' },
	bucket: { one: 'Bucket', many: 'Buckets' },
	queue: { one: 'Queue', many: 'Queues' },
	cluster: { one: 'Kubernetes cluster', many: 'Kubernetes clusters' },
	node: { one: 'Server', many: 'Servers' }
};

export function isResourceKind(kind: string): kind is PaletteResourceKind {
	return (RESOURCE_KINDS as readonly string[]).includes(kind);
}

/** Every node opens the Servers page, so a node is told apart by name and the rest by address. */
export function resourceId(resource: Pick<PaletteResource, 'kind' | 'name' | 'href'>): string {
	return resource.kind === 'node' ? `node:${resource.name}` : `${resource.kind}:${resource.href}`;
}

export function resourceEntry(resource: PaletteResource): PaletteEntry {
	const labels = RESOURCE_LABELS[resource.kind];
	return {
		id: resourceId(resource),
		kind: resource.kind,
		label: resource.name,
		href: resource.href,
		group: labels.many,
		context: labels.one,
		...(resource.detail ? { summary: resource.detail, keywords: [resource.detail] } : {})
	};
}

/**
 * The static part of the index: main navigation (each page's tabs after it), other pages, both
 * areas' sections, then actions.
 *
 * A section that opens the same page as a main navigation entry (Servers, Updates) is folded into
 * that entry instead of being listed twice: the entry keeps its place and gains the section's
 * name, keywords, summary and area.
 */
export function buildIndex(sources: PaletteSources): PaletteEntry[] {
	const pages: PaletteEntry[] = [];
	for (const item of sources.nav) {
		pages.push({
			id: `nav:${item.id}`,
			kind: 'page',
			label: item.label,
			href: item.href,
			group: GO_TO,
			context: GO_TO,
			keywords: item.keywords,
			pinned: true
		});
		for (const tab of item.tabs ?? [])
			pages.push({
				id: `tab:${item.id}:${tab.label}`,
				kind: 'page',
				label: tab.label,
				href: tab.href,
				group: GO_TO,
				context: item.label,
				keywords: tab.keywords
			});
	}
	const extras = sources.extras ?? [];
	// Copied, because folding a section in below rewrites the page it lands on.
	pages.push(...extras.filter((entry) => entry.kind !== 'action').map((entry) => ({ ...entry })));

	const byHref = new Map(pages.map((entry) => [entry.href, entry]));
	const sections: PaletteEntry[] = [];
	for (const item of sources.sections) {
		const context = item.group ? `${item.area} · ${item.group}` : item.area;
		const page = byHref.get(item.href);
		if (page) {
			page.context = context;
			page.summary ??= item.summary;
			page.keywords = [...(page.keywords ?? []), item.label, ...(item.keywords ?? [])];
			continue;
		}
		sections.push({
			id: `section:${item.id}`,
			kind: 'section',
			label: item.label,
			href: item.href,
			group: item.area,
			context,
			summary: item.summary,
			keywords: item.keywords
		});
	}

	return [...pages, ...sections, ...extras.filter((entry) => entry.kind === 'action')];
}

/** Lower case, accents and curly quotes removed, runs of spaces collapsed. */
export function normalise(text: string): string {
	return text
		.normalize('NFD')
		.replace(/[̀-ͯ]/g, '')
		.toLowerCase()
		.replace(/[‘’]/g, "'")
		.replace(/\s+/g, ' ')
		.trim();
}

/**
 * How well an entry matches, best first. Ties keep the index's order, so the main navigation
 * leads its tier and resources follow the pages that list them.
 */
export const TIER = {
	exact: 0,
	prefix: 1,
	wordStart: 2,
	substring: 3,
	keyword: 4,
	summary: 5
} as const;

const WORD_CHAR = /[\p{L}\p{N}]/u;

/** Whether `needle` begins a word of `text` ("avail" in "high availability"). */
function startsWord(text: string, needle: string): boolean {
	for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1))
		if (at === 0 || !WORD_CHAR.test(text[at - 1]!)) return true;
	return false;
}

function labelTier(label: string, needle: string): number | null {
	if (label === needle) return TIER.exact;
	if (label.startsWith(needle)) return TIER.prefix;
	if (startsWord(label, needle)) return TIER.wordStart;
	if (label.includes(needle)) return TIER.substring;
	return null;
}

interface Haystack {
	label: string;
	keywords: string[];
	/** Summary and context: prose, so a word only matches where one of its words begins. */
	prose: string[];
}

function haystack(entry: PaletteEntry): Haystack {
	const prose = [entry.summary ?? ''];
	// "database prod" narrows to databases. A heading that only repeats the context adds nothing.
	if (entry.context !== entry.group) prose.push(entry.context);
	return {
		label: normalise(entry.label),
		keywords: (entry.keywords ?? []).map(normalise),
		prose: prose.map(normalise).filter(Boolean)
	};
}

function wordTier(hay: Haystack, word: string): number | null {
	const label = labelTier(hay.label, word);
	if (label !== null) return label;
	if (hay.keywords.some((keyword) => keyword.includes(word))) return TIER.keyword;
	if (hay.prose.some((text) => startsWord(text, word))) return TIER.summary;
	return null;
}

/**
 * An entry's tier for a normalised query, or null when it does not match. Every word must match
 * somewhere and the weakest word decides, unless the query as typed sits in the label ("log ret"
 * is a prefix of "Log retention & rules").
 */
export function matchTier(entry: PaletteEntry, query: string): number | null {
	if (!query) return null;
	const hay = haystack(entry);
	const whole = labelTier(hay.label, query);
	let weakest = -1;
	for (const word of query.split(' ')) {
		const tier = wordTier(hay, word);
		if (tier === null) return whole;
		weakest = Math.max(weakest, tier);
	}
	return whole === null ? weakest : Math.min(whole, weakest);
}

/** The entries a query matches, best first. An empty query matches nothing (see `emptyState`). */
export function searchPalette(index: PaletteEntry[], query: string, limit = 50): PaletteEntry[] {
	const needle = normalise(query);
	if (!needle) return [];
	const hits: Array<{ entry: PaletteEntry; tier: number; at: number }> = [];
	for (const [at, entry] of index.entries()) {
		const tier = matchTier(entry, needle);
		if (tier !== null) hits.push({ entry, tier, at });
	}
	hits.sort((a, b) => a.tier - b.tier || a.at - b.at);
	return hits.slice(0, limit).map((hit) => hit.entry);
}

/**
 * Ranked entries under their headings. A heading appears where its best entry ranked, so the
 * first row is always the best match; rows keep their rank within a heading.
 */
export function groupEntries(entries: PaletteEntry[]): PaletteGroup[] {
	const groups = new Map<string, PaletteEntry[]>();
	for (const entry of entries) {
		const items = groups.get(entry.group);
		if (items) items.push(entry);
		else groups.set(entry.group, [entry]);
	}
	return [...groups].map(([heading, items]) => ({ heading, items }));
}

/** Nothing typed: where this person has been, then the main navigation. */
export function emptyState(index: PaletteEntry[], recents: PaletteEntry[]): PaletteGroup[] {
	return [
		{ heading: RECENT, items: recents },
		{ heading: GO_TO, items: index.filter((entry) => entry.pinned) }
	].filter((group) => group.items.length > 0);
}
