/**
 * Pins (D317): the pages a person keeps at the top of the main sidebar, under Overview.
 *
 * Two things can be pinned: a Settings or Platform section (Updates, Platform backups), and one
 * resource (this project, this database). Main-navigation entries cannot: they are already one
 * click away. A resource belongs to one organisation, so its pin records which and is drawn only
 * there; a section is the same page in every organisation, so its pin follows the person.
 *
 * Pins live in a cookie, so the server draws the Pinned group on first paint. A cookie is whatever
 * the browser sends, so everything here treats it as untrusted, on the server and on the client:
 * a section is stored by id only and its label, icon and address always come from the registry; a
 * resource's address must stay on this origin; and anything malformed is dropped without an error.
 *
 * Pure on purpose (no Svelte, no icons): the registries are passed in, so `bun test` covers it.
 */

export const PINS_COOKIE = 'yoal_nav_pins';
/** One year: pins are a preference, not a session. */
export const PINS_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/** More than this stops being a shortlist and pushes the navigation itself off the screen. */
export const MAX_PINS = 12;
export const MAX_PIN_LABEL = 64;
export const MAX_PIN_HREF = 256;
/** An organisation id as the auth tables write it; anything else in a cookie is not one. */
const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

/** Browsers drop a cookie past about 4096 bytes, name and attributes included. */
const MAX_COOKIE_VALUE = 3800;
/** A cookie this app wrote is never larger; anything bigger is not parsed at all. */
const MAX_RAW = 8192;
/** Entries read from a cookie before giving up, so a long list of junk costs nothing. */
const MAX_SCAN = 64;

/** The resource kinds that can be pinned; each matches the prefix of its pane's `Subnav.key`. */
export const PIN_KINDS = [
	'project',
	'function',
	'database',
	'storage',
	'broker',
	'kubernetes'
] as const;
export type PinKind = (typeof PIN_KINDS)[number];

/** A Settings or Platform section, by registry id. */
export type SectionPin = `section:${string}`;

/** One resource. Its label is the only free text a pin carries, so it is capped and cleaned. */
export interface ResourcePin {
	kind: PinKind;
	/** The organisation the resource is in: the same address in another one is another resource. */
	org: string;
	href: string;
	label: string;
}

export type Pin = SectionPin | ResourcePin;

/** What a pane offers to pin (`Subnav.pin`, `SubnavItem.pin`): `section:<id>` or `<kind>:<name>`. */
export interface PinDescriptor {
	id: string;
	label: string;
	href: string;
}

const SECTION_PREFIX = 'section:';

/** Identity of a pin: two pins with the same key are the same pin. */
export function pinKey(pin: Pin): string {
	return typeof pin === 'string' ? pin : `${pin.kind}:${pin.org}:${pin.href}`;
}

/** The registry id of a section pin, or null for a resource. */
export function pinSectionId(pin: Pin): string | null {
	return typeof pin === 'string' ? pin.slice(SECTION_PREFIX.length) : null;
}

function isPinKind(value: unknown): value is PinKind {
	return typeof value === 'string' && (PIN_KINDS as readonly string[]).includes(value);
}

/** Only used to resolve a path; `.invalid` never names a real host. */
const ORIGIN = 'http://pins.invalid';

/**
 * A path on this origin, or null. `//host` and `/\host` are other hosts to a browser, and it strips
 * tabs and newlines before parsing (`/<tab>/host` too), so none of those may appear; the parsed
 * path is checked again because `/..//host` only becomes `//host` once resolved.
 */
export function safePinHref(value: unknown): string | null {
	if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PIN_HREF) return null;
	if (value[0] !== '/' || value[1] === '/') return null;
	// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
	if (/[\\\x00-\x20\x7f]/.test(value)) return null;
	let url: URL;
	try {
		url = new URL(value, ORIGIN);
	} catch {
		return null;
	}
	if (url.origin !== ORIGIN) return null;
	const path = `${url.pathname}${url.search}`;
	if (path[0] !== '/' || path[1] === '/' || path.length > MAX_PIN_HREF) return null;
	return path;
}

/** Characters that can hide or reorder text: controls, line separators and bidi overrides. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is removed
const UNSAFE_LABEL = /[\x00-\x1f\x7f-\x9f\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;

/** One line of plain text no longer than `MAX_PIN_LABEL`, or null when nothing is left. */
export function safePinLabel(value: unknown): string | null {
	if (typeof value !== 'string') return null;
	const text = value
		.slice(0, MAX_PIN_LABEL * 8)
		.replace(UNSAFE_LABEL, ' ')
		.replace(/\s+/g, ' ')
		.trim();
	if (!text) return null;
	// By code point, so an emoji or an astral character is never cut in half.
	const points = [...text];
	return points.length <= MAX_PIN_LABEL
		? text
		: `${points
				.slice(0, MAX_PIN_LABEL - 1)
				.join('')
				.trimEnd()}…`;
}

function knownIds(sectionIds: Iterable<string>): ReadonlySet<string> {
	return sectionIds instanceof Set ? (sectionIds as Set<string>) : new Set(sectionIds);
}

function sanitisePin(value: unknown, known: ReadonlySet<string>): Pin | null {
	if (typeof value === 'string') {
		if (!value.startsWith(SECTION_PREFIX)) return null;
		const id = value.slice(SECTION_PREFIX.length);
		return known.has(id) ? `${SECTION_PREFIX}${id}` : null;
	}
	if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
	const { kind, org, href, label } = value as Record<string, unknown>;
	if (!isPinKind(kind)) return null;
	if (typeof org !== 'string' || !ORG_ID.test(org)) return null;
	const safeHref = safePinHref(href);
	const safeLabel = safePinLabel(label);
	if (!safeHref || !safeLabel) return null;
	// A fresh object: nothing else the cookie carried comes along.
	return { kind, org, href: safeHref, label: safeLabel };
}

/**
 * The pins in an untrusted value: known sections and well-formed resources, each once, in order,
 * at most `MAX_PINS`. `sectionIds` is every id in the section registry.
 */
export function sanitisePins(value: unknown, sectionIds: Iterable<string>): Pin[] {
	if (!Array.isArray(value)) return [];
	const known = knownIds(sectionIds);
	const seen = new Set<string>();
	const out: Pin[] = [];
	for (const entry of value.slice(0, MAX_SCAN)) {
		const pin = sanitisePin(entry, known);
		if (!pin) continue;
		const key = pinKey(pin);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(pin);
		if (out.length === MAX_PINS) break;
	}
	return out;
}

/** The pins in a cookie's (already decoded) value; a missing or malformed one is no pins. */
export function parsePins(raw: string | null | undefined, sectionIds: Iterable<string>): Pin[] {
	if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_RAW) return [];
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return [];
	}
	return sanitisePins(value, sectionIds);
}

/**
 * The pins in a `document.cookie` string, or null when the cookie is not set at all (which is not
 * the same as set and empty: the caller then keeps what it has).
 */
export function readPinsCookie(header: string, sectionIds: Iterable<string>): Pin[] | null {
	for (const part of header.split(';')) {
		const at = part.indexOf('=');
		if (at < 0 || part.slice(0, at).trim() !== PINS_COOKIE) continue;
		let raw: string;
		try {
			raw = decodeURIComponent(part.slice(at + 1).trim());
		} catch {
			return [];
		}
		return parsePins(raw, sectionIds);
	}
	return null;
}

function encoded(pins: readonly Pin[]): string {
	return encodeURIComponent(JSON.stringify(pins));
}

/** The leading pins that fit the cap and one cookie; in practice all of them. */
export function fitPins(pins: readonly Pin[]): Pin[] {
	let list = pins.slice(0, MAX_PINS);
	while (list.length > 0 && encoded(list).length > MAX_COOKIE_VALUE) list = list.slice(0, -1);
	return list;
}

/** The cookie's value before encoding: sections as `section:<id>`, resources as objects. */
export function serialisePins(pins: readonly Pin[]): string {
	return JSON.stringify(fitPins(pins));
}

/** What to assign to `document.cookie` to store the pins. */
export function pinsCookie(pins: readonly Pin[], options: { secure?: boolean } = {}): string {
	return [
		`${PINS_COOKIE}=${encoded(fitPins(pins))}`,
		'Path=/',
		`Max-Age=${PINS_COOKIE_MAX_AGE}`,
		'SameSite=Lax',
		...(options.secure ? ['Secure'] : [])
	].join('; ');
}

/**
 * The pin a pane's descriptor stands for, or null when it is not something that can be pinned.
 * `org` is the organisation the pane is showing, which a resource's pin records.
 */
export function pinFromDescriptor(
	descriptor: PinDescriptor,
	sectionIds: Iterable<string>,
	org: string
): Pin | null {
	if (descriptor.id.startsWith(SECTION_PREFIX))
		return sanitisePin(descriptor.id, knownIds(sectionIds));
	const at = descriptor.id.indexOf(':');
	if (at < 1) return null;
	return sanitisePin(
		{ kind: descriptor.id.slice(0, at), org, href: descriptor.href, label: descriptor.label },
		new Set()
	);
}

/**
 * The list with `pin` added at the end (pins keep their place, so the list stays learnable).
 * `full` means it was not added: the cap is reached, or one more would not fit the cookie.
 */
export function withPin(pins: readonly Pin[], pin: Pin): { pins: Pin[]; full: boolean } {
	const key = pinKey(pin);
	if (pins.some((other) => pinKey(other) === key)) return { pins: [...pins], full: false };
	if (pins.length >= MAX_PINS) return { pins: [...pins], full: true };
	const next = fitPins([...pins, pin]);
	return next.length > pins.length ? { pins: next, full: false } : { pins: [...pins], full: true };
}

export function withoutPin(pins: readonly Pin[], pin: Pin): Pin[] {
	const key = pinKey(pin);
	return pins.filter((other) => pinKey(other) !== key);
}

/** A section the viewer may open, as the registry names it. */
export interface PinSectionEntry {
	id: string;
	label: string;
	/** Already resolved against the app's base path. */
	href: string;
}

/** A pin ready to draw. */
export interface PinRow {
	key: string;
	pin: Pin;
	label: string;
	href: string;
	/** Registry id when the pin is a section. */
	section: string | null;
	/** Resource kind when the pin is a resource. */
	kind: PinKind | null;
}

/**
 * The pins this viewer sees, in their order. A section's label and address come from `sections`
 * (the ones the viewer may open), never from the cookie, so a section they lost access to simply
 * is not listed; a resource shows only in its own organisation (`org`, the one being viewed) and
 * while its area (`kinds`) is one the viewer has. Hidden pins stay stored, so they return when the
 * viewer switches back or regains access.
 */
export function resolvePins(
	pins: readonly Pin[],
	registry: { sections: readonly PinSectionEntry[]; kinds: Iterable<PinKind>; org: string }
): PinRow[] {
	const sections = new Map(registry.sections.map((entry) => [entry.id, entry]));
	const kinds = new Set(registry.kinds);
	const seen = new Set<string>();
	const rows: PinRow[] = [];
	for (const pin of pins) {
		const key = pinKey(pin);
		if (seen.has(key)) continue;
		seen.add(key);
		if (typeof pin === 'string') {
			const entry = sections.get(pin.slice(SECTION_PREFIX.length));
			if (entry)
				rows.push({
					key,
					pin,
					label: entry.label,
					href: entry.href,
					section: entry.id,
					kind: null
				});
		} else if (pin.org === registry.org && kinds.has(pin.kind)) {
			rows.push({ key, pin, label: pin.label, href: pin.href, section: null, kind: pin.kind });
		}
	}
	return rows.slice(0, MAX_PINS);
}

/** Whether a URL is the pinned address or a page below it. */
export function pinHrefCovers(href: string, pathname: string): boolean {
	const path = href.split('?')[0]!;
	return pathname === path || pathname.startsWith(`${path}/`);
}
