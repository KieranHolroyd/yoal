import { getContext, setContext } from 'svelte';
import { browser } from '$app/env';
import { resolve } from '$app/paths';
import { page } from '$app/state';
import { toast } from '#lib/inbox/toast.js';
import { provideSubnavPins } from '#lib/nav/SubnavPane.svelte';
import type { SubnavPin, SubnavPins } from '#lib/nav/subnav.js';
import type { LayoutData } from '../../$types';
import { SECTIONS, sectionForPath, type Section } from '../../settings/_lib/sections.js';
import { areaSections } from '../../settings/_lib/subnav.js';
import { allMainNavItems, inMainNav, mainNavItemVisible, type MainNavIcon } from './main-nav.js';
import {
	MAX_PINS,
	PIN_KINDS,
	pinFromDescriptor,
	pinHrefCovers,
	pinKey,
	pinsCookie,
	readPinsCookie,
	resolvePins,
	sanitisePins,
	withPin,
	withoutPin,
	type Pin,
	type PinKind,
	type PinRow
} from './pins.js';

/**
 * The viewer's pins as the dashboard reads and changes them (D317). The rules (what a pin is, what
 * a cookie may contain) are in `pins.ts`; this adds the reactive list, the registries a pin is
 * resolved against, and the cookie write.
 *
 * One instance per dashboard layout, handed down by context: module state would be shared between
 * requests on the server, and one person's pins would be drawn for another.
 */

/** What the pins read from the dashboard layout's data: the stored list, and who is looking. */
export type PinsSource = Pick<
	LayoutData,
	'navPins' | 'permissions' | 'can' | 'features' | 'role' | 'org'
>;

/** A pin as the sidebar draws it. */
export interface PinnedRow extends PinRow {
	icon: MainNavIcon;
}

/** Every id in the section registry; the same list the server checks the cookie against. */
const SECTION_IDS: ReadonlySet<string> = new Set(SECTIONS.map((entry) => entry.id));

/** A pinned resource borrows the icon, and the visibility, of its area's main-navigation entry. */
const KIND_NAV: Record<PinKind, string> = {
	project: 'projects',
	function: 'functions',
	database: 'databases',
	storage: 'storage',
	broker: 'brokers',
	kubernetes: 'kubernetes'
};

class Pins implements SubnavPins {
	readonly #source: () => PinsSource;

	constructor(source: () => PinsSource) {
		this.#source = source;
	}

	/**
	 * What the server read from the cookie. On its own so `list` only starts over when the layout's
	 * load really ran again, not each time its data object is rebuilt around the same array.
	 */
	readonly #seed = $derived.by(() => this.#source().navPins);

	/**
	 * The stored pins, in order. Follows the layout's data, and a toggle overrides it at once, until
	 * the server next reads the cookie (which by then holds the same list).
	 */
	list = $derived.by((): Pin[] => sanitisePins(this.#seed, SECTION_IDS));

	/** The sections this person may open, both areas. */
	readonly #sections = $derived.by((): Section[] => {
		const data = this.#source();
		return [...areaSections('settings', data), ...areaSections('platform', data)];
	});

	/** The ones a pin may name: a section that is a main-navigation entry would be listed twice. */
	readonly #pinnable = $derived.by((): Section[] =>
		this.#sections.filter((entry) => !inMainNav(entry.href))
	);

	/** The pins this person sees, ready to draw; one they can no longer open is left out. */
	readonly rows = $derived.by((): PinnedRow[] => {
		const data = this.#source();
		const sections = this.#pinnable;
		const nav = allMainNavItems();
		const kindIcons: Partial<Record<PinKind, MainNavIcon>> = {};
		for (const kind of PIN_KINDS) {
			const item = nav.find((entry) => entry.id === KIND_NAV[kind]);
			if (item && mainNavItemVisible(item, data)) kindIcons[kind] = item.icon;
		}
		const rows: PinnedRow[] = [];
		for (const row of resolvePins(this.list, {
			sections: sections.map((entry) => ({
				id: entry.id,
				label: entry.label,
				href: resolve(entry.href)
			})),
			kinds: PIN_KINDS.filter((kind) => kindIcons[kind]),
			org: data.org.id
		})) {
			const icon = row.kind
				? kindIcons[row.kind]
				: sections.find((entry) => entry.id === row.section)?.icon;
			if (icon) rows.push({ ...row, icon });
		}
		return rows;
	});

	#has(pin: Pin): boolean {
		const key = pinKey(pin);
		return this.list.some((other) => pinKey(other) === key);
	}

	/**
	 * The pin a pane's descriptor stands for. While the server renders, `resolve()` gives a path
	 * relative to the page (`../projects/shop`); a pin stores the absolute one, so the descriptor's
	 * is made absolute first. Without this a pinned resource is drawn as not pinned until hydration.
	 */
	#pinFor(descriptor: SubnavPin): Pin | null {
		let href = descriptor.href;
		if (!href.startsWith('/')) {
			try {
				// eslint-disable-next-line svelte/prefer-svelte-reactivity -- parsed and discarded, never kept as state
				const url = new URL(href, page.url.href);
				href = `${url.pathname}${url.search}`;
			} catch {
				return null;
			}
		}
		return pinFromDescriptor({ ...descriptor, href }, SECTION_IDS, this.#source().org.id);
	}

	isPinned(descriptor: SubnavPin): boolean {
		const pin = this.#pinFor(descriptor);
		return pin !== null && this.#has(pin);
	}

	/** Pin what a pane offers, or unpin it. Something that cannot be pinned is ignored. */
	toggle(descriptor: SubnavPin): void {
		const pin = this.#pinFor(descriptor);
		if (pin) this.#set(pin, !this.#has(pin));
	}

	unpin(row: PinRow): void {
		this.#set(row.pin, false);
	}

	/** Whether the URL is the pinned page or one below it. */
	isActive(row: PinRow, pathname: string): boolean {
		// The registry decides for a section: General (`/settings`) is not every settings page.
		if (row.section) return sectionForPath(pathname, this.#sections)?.id === row.section;
		return pinHrefCovers(row.href, pathname);
	}

	#set(pin: Pin, pinned: boolean): void {
		if (!browser) return;
		// Another tab may have changed the pins since this page loaded, so the change is applied to
		// what the cookie holds now, not to this tab's copy.
		const stored = readPinsCookie(document.cookie, SECTION_IDS) ?? this.list;
		let next: Pin[];
		if (pinned) {
			const added = withPin(stored, pin);
			if (added.full)
				toast.info(`You can pin up to ${MAX_PINS} pages`, {
					description: 'Unpin one to make room.',
					record: false
				});
			next = added.pins;
		} else {
			next = withoutPin(stored, pin);
		}
		this.list = next;
		document.cookie = pinsCookie(next, { secure: location.protocol === 'https:' });
	}
}

export type { Pins };

const KEY = Symbol('yoal.nav-pins');

/**
 * Called once by the dashboard layout, with its data. Also what lets every sidebar pane show its
 * pin toggles (`provideSubnavPins`).
 */
export function providePins(source: () => PinsSource): Pins {
	return setContext(KEY, provideSubnavPins(new Pins(source)));
}

/** The pins, or undefined outside the dashboard layout. */
export function usePins(): Pins | undefined {
	return getContext<Pins | undefined>(KEY);
}
