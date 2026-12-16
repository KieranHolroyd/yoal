/**
 * The dashboard's keyboard shortcuts: who answers a contested key, and the one list of every
 * shortcut that the `?` overlay draws (D317, D362).
 *
 * **Owners.** ⌘K / Ctrl+K opens the dashboard's "Jump to…" palette and `?` opens the shortcuts
 * overlay, except while a tool that had the key first is in use: the Logs Explorer (⌘K is its saved
 * queries, `?` its own help sheet) and the database Studio (⌘K is its tree filter). Each such tool
 * registers a test here, and the dashboard stands aside while any test passes. Asking, rather than
 * racing on `event.defaultPrevented`, keeps the answer the same whichever listener the browser
 * happens to call first (that order follows which component mounted first). Owners are
 * browser-only state: tools register when they mount and withdraw when they are destroyed.
 *
 * **Registry.** `SHORTCUT_GROUPS` lists every shortcut, grouped by where it works. A component
 * that adds or changes a key adds or changes its row here, so the overlay never drifts from the
 * handlers.
 */
import { LOG_SHORTCUTS } from '#lib/logs/keyboard.js';

/** The keys a tool can take from the dashboard while it is in use. */
export type ClaimableShortcut = 'palette' | 'help';

const owners: Record<ClaimableShortcut, Set<() => boolean>> = {
	palette: new Set(),
	help: new Set()
};

/** Keep `key` while `owns()` is true. Returns the function that withdraws the claim. */
export function claimShortcut(key: ClaimableShortcut, owns: () => boolean): () => void {
	owners[key].add(owns);
	return () => {
		owners[key].delete(owns);
	};
}

/** Whether a tool on the page wants `key` right now. */
export function shortcutClaimed(key: ClaimableShortcut): boolean {
	for (const owns of owners[key]) if (owns()) return true;
	return false;
}

/** Keep ⌘K while `owns()` is true. Returns the function that withdraws the claim. */
export function claimPaletteShortcut(owns: () => boolean): () => void {
	return claimShortcut('palette', owns);
}

/** Whether a tool on the page wants ⌘K right now. */
export function paletteShortcutClaimed(): boolean {
	return shortcutClaimed('palette');
}

// --- registry --------------------------------------------------------------------------------

/**
 * One key of a combination. `mod` is ⌘ on Apple devices and Ctrl elsewhere; every other value is
 * drawn as written.
 */
export type ShortcutKey = string;

export interface Shortcut {
	/** Pressed together, in order. */
	keys: ShortcutKey[];
	label: string;
	/** Shown only when the viewer has this (the assistant, the cloud shell). */
	requires?: ShortcutRequirement;
}

export type ShortcutRequirement = 'assistant' | 'cloudShell';

export interface ShortcutGroup {
	id: string;
	label: string;
	/** Where the group's keys work, said in a few words; omitted for the ones that work everywhere. */
	where?: string;
	/** The pages the group's keys work on. Omitted: everywhere in the dashboard. */
	on?: (pathname: string) => boolean;
	shortcuts: Shortcut[];
}

const under = (path: string) => (pathname: string) =>
	pathname === path || pathname.startsWith(`${path}/`);

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
	{
		id: 'everywhere',
		label: 'Everywhere',
		shortcuts: [
			{ keys: ['mod', 'K'], label: 'Jump to a page, setting or resource' },
			{ keys: ['?'], label: 'Show these shortcuts' },
			{ keys: ['mod', 'B'], label: 'Show or hide the sidebar' },
			{ keys: ['mod', 'I'], label: 'Open or close the assistant', requires: 'assistant' },
			{ keys: ['Ctrl', '`'], label: 'Open or close the cloud shell', requires: 'cloudShell' }
		]
	},
	{
		id: 'palette',
		label: 'Jump to…',
		where: 'While the palette is open',
		shortcuts: [
			{ keys: ['↑', '↓'], label: 'Move between results' },
			{ keys: ['↵'], label: 'Open the result' },
			{ keys: ['mod', '↵'], label: 'Open the result in a new tab' },
			{ keys: ['esc'], label: 'Close (also ⌘K / Ctrl+K)' }
		]
	},
	{
		id: 'errors',
		label: 'Errors',
		where: 'On the issue list. Resolve, ignore and unresolve need a role that manages errors',
		on: (pathname) => pathname === '/errors',
		shortcuts: [
			{ keys: ['/'], label: 'Search issues' },
			{ keys: ['j'], label: 'Next issue (also ↓)' },
			{ keys: ['k'], label: 'Previous issue (also ↑)' },
			{ keys: ['x'], label: 'Select the issue' },
			{ keys: ['o'], label: 'Open the issue' },
			{ keys: ['r'], label: 'Resolve' },
			{ keys: ['i'], label: 'Ignore' },
			{ keys: ['u'], label: 'Mark unresolved' },
			{ keys: ['esc'], label: 'Clear the selection' }
		]
	},
	{
		id: 'switches',
		label: 'Platform switches',
		where: 'Platform → Environment → Switches',
		on: (pathname) => pathname === '/settings/system',
		shortcuts: [
			{ keys: ['/'], label: 'Search switches' },
			{ keys: ['mod', 'S'], label: 'Review and save the changes' }
		]
	},
	{
		id: 'logs',
		label: 'Logs Explorer',
		where: 'On Logs, and in any log view while it has focus. ? there opens its query syntax too',
		on: under('/logs'),
		shortcuts: LOG_SHORTCUTS.map((shortcut) => ({
			keys: shortcut.keys.map((key) => (key === '⌘' ? 'mod' : key)),
			label: shortcut.label
		}))
	},
	{
		id: 'studio',
		label: 'Database Studio',
		where: 'In a database’s Studio',
		on: (pathname) => /^\/databases\/[^/]+\/studio(\/|$)/.test(pathname),
		shortcuts: [{ keys: ['mod', 'K'], label: 'Filter the tables and collections' }]
	}
];

/** What the viewer has, for `Shortcut.requires`. */
export type ShortcutViewer = Partial<Record<ShortcutRequirement, boolean>>;

/**
 * The groups for the overlay: the ones that work on this page first, then the rest, each holding
 * only the shortcuts this viewer has.
 */
export function shortcutGroupsFor(
	pathname: string,
	viewer: ShortcutViewer
): { here: ShortcutGroup[]; elsewhere: ShortcutGroup[] } {
	const here: ShortcutGroup[] = [];
	const elsewhere: ShortcutGroup[] = [];
	for (const group of SHORTCUT_GROUPS) {
		const shortcuts = group.shortcuts.filter(
			(shortcut) => !shortcut.requires || viewer[shortcut.requires] === true
		);
		if (shortcuts.length === 0) continue;
		const entry = { ...group, shortcuts };
		(!group.on || group.on(pathname) ? here : elsewhere).push(entry);
	}
	return { here, elsewhere };
}

/** A key as this keyboard labels it. */
export function shortcutKeyLabel(key: ShortcutKey, mac: boolean): string {
	if (key === 'mod') return mac ? '⌘' : 'Ctrl';
	return key;
}

/** The whole combination as words for screen readers and `aria-keyshortcuts`-style text. */
export function shortcutText(keys: ShortcutKey[], mac: boolean): string {
	return keys.map((key) => shortcutKeyLabel(key, mac)).join(mac ? '' : '+');
}

/** Whether a key press lands in something that takes text: a single-key shortcut must not act there. */
export function typingTarget(target: EventTarget | null): boolean {
	if (!(target instanceof Element)) return false;
	return (
		target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !==
			null || target.closest('.xterm, .cm-editor, .monaco-editor') !== null
	);
}
