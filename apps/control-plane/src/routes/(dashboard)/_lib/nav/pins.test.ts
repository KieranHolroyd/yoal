import { describe, expect, test } from 'bun:test';
import {
	MAX_PINS,
	MAX_PIN_LABEL,
	PINS_COOKIE,
	fitPins,
	parsePins,
	pinFromDescriptor,
	pinHrefCovers,
	pinKey,
	pinSectionId,
	pinsCookie,
	readPinsCookie,
	resolvePins,
	safePinHref,
	safePinLabel,
	sanitisePins,
	serialisePins,
	withPin,
	withoutPin,
	type Pin,
	type ResourcePin
} from './pins.js';

/** A stand-in for the section registry's ids. */
const IDS = ['updates', 'backups', 'members', 'general'];

/** The organisation being viewed, and another the same person belongs to. */
const ORG = 'org_a';
const OTHER_ORG = 'org_b';

const project = (slug: string, label = slug, org = ORG): ResourcePin => ({
	kind: 'project',
	org,
	href: `/projects/${slug}`,
	label
});

/** What the browser sends back for a list the app stored. */
const cookieValue = (pins: unknown) => JSON.stringify(pins);

describe('parsePins', () => {
	test('round-trips what serialisePins wrote', () => {
		const pins: Pin[] = [
			'section:updates',
			project('shop', 'Shop'),
			{ kind: 'database', org: ORG, href: '/databases/main', label: 'main' }
		];
		expect(parsePins(serialisePins(pins), IDS)).toEqual(pins);
	});

	test('a missing, empty or malformed cookie is no pins', () => {
		expect(parsePins(undefined, IDS)).toEqual([]);
		expect(parsePins(null, IDS)).toEqual([]);
		expect(parsePins('', IDS)).toEqual([]);
		expect(parsePins('not json', IDS)).toEqual([]);
		expect(parsePins('["section:updates"', IDS)).toEqual([]);
		expect(parsePins('{"0":"section:updates"}', IDS)).toEqual([]);
		expect(parsePins('"section:updates"', IDS)).toEqual([]);
		expect(parsePins('null', IDS)).toEqual([]);
		expect(parsePins('42', IDS)).toEqual([]);
	});

	test('an oversized cookie is not parsed at all', () => {
		const huge = cookieValue(['section:updates', 'x'.repeat(10_000)]);
		expect(parsePins(huge, IDS)).toEqual([]);
	});

	test('drops malformed entries and keeps the good ones in order', () => {
		const raw = cookieValue([
			null,
			7,
			true,
			[],
			['section:updates'],
			{},
			{ kind: 'project', org: ORG },
			{ kind: 'project', org: ORG, href: '/projects/a' },
			{ kind: 'project', org: ORG, label: 'A' },
			{ kind: 'project', org: ORG, href: 42, label: 'A' },
			{ kind: 'project', org: ORG, href: '/projects/a', label: 42 },
			{ kind: 'project', org: ORG, href: '/projects/a', label: '   ' },
			{ kind: 'spaceship', org: ORG, href: '/projects/a', label: 'A' },
			// No organisation, or something that is not an id.
			{ kind: 'project', href: '/projects/a', label: 'A' },
			{ kind: 'project', org: 42, href: '/projects/a', label: 'A' },
			{ kind: 'project', org: '', href: '/projects/a', label: 'A' },
			{ kind: 'project', org: 'a b;c', href: '/projects/a', label: 'A' },
			{ kind: 'project', org: 'x'.repeat(65), href: '/projects/a', label: 'A' },
			{ kind: ['project'], href: '/projects/a', label: 'A' },
			'section:members',
			project('ok', 'Fine')
		]);
		expect(parsePins(raw, IDS)).toEqual(['section:members', project('ok', 'Fine')]);
	});

	test('accepts only section ids the registry knows', () => {
		const raw = cookieValue([
			'section:nope',
			'section:',
			'section:__proto__',
			'section:constructor',
			'updates',
			'page:updates',
			'section:Updates',
			'section:updates '
		]);
		expect(parsePins(raw, IDS)).toEqual([]);
		expect(parsePins(cookieValue(['section:backups']), IDS)).toEqual(['section:backups']);
	});

	test('keeps nothing but kind, organisation, href and label from a resource', () => {
		const raw =
			'[{"kind":"project","org":"org_a","href":"/projects/a","label":"A","icon":"x","__proto__":{"admin":true}}]';
		const [pin] = parsePins(raw, IDS);
		expect(pin).toEqual(project('a', 'A'));
		expect(Object.keys(pin as ResourcePin).sort()).toEqual(['href', 'kind', 'label', 'org']);
		expect(({} as { admin?: boolean }).admin).toBeUndefined();
	});

	test('refuses addresses that leave this origin', () => {
		const evil = [
			'//evil.example',
			'//evil.example/projects/a',
			'/\\evil.example',
			'\\\\evil.example',
			'/\t/evil.example',
			'/\n/evil.example',
			'/..//evil.example',
			'/a/../..//evil.example',
			'https://evil.example',
			'https://evil.example/projects/a',
			'http://evil.example',
			'javascript:alert(1)',
			'JaVaScRiPt:alert(1)',
			'data:text/html,hi',
			'mailto:someone@example.com',
			'projects/a',
			'./projects/a',
			'../projects/a',
			'?tab=x',
			'#top',
			'',
			' /projects/a',
			'/projects/a b',
			`/${'a'.repeat(400)}`
		];
		for (const href of evil) {
			expect(safePinHref(href)).toBeNull();
			expect(
				parsePins(cookieValue([{ kind: 'project', org: ORG, href, label: 'A' }]), IDS)
			).toEqual([]);
		}
	});

	test('keeps a same-origin path, its query, and drops the fragment', () => {
		expect(safePinHref('/projects/a')).toBe('/projects/a');
		expect(safePinHref('/projects/a?tab=logs')).toBe('/projects/a?tab=logs');
		expect(safePinHref('/projects/a#frag')).toBe('/projects/a');
		expect(safePinHref('/projects/a/../b')).toBe('/projects/b');
		expect(safePinHref('/')).toBe('/');
		expect(safePinHref(undefined)).toBeNull();
		expect(safePinHref({ toString: () => '/projects/a' })).toBeNull();
	});

	test('caps and cleans labels', () => {
		const long = safePinLabel('x'.repeat(500))!;
		expect([...long]).toHaveLength(MAX_PIN_LABEL);
		expect(long.endsWith('…')).toBe(true);
		expect(safePinLabel('  My\n\tproject\x00 ')).toBe('My project');
		// A right-to-left override would let a label read as something else.
		expect(safePinLabel(`safe${String.fromCodePoint(0x202e)}gnp.exe`)).toBe('safe gnp.exe');
		expect(safePinLabel('\x00\n')).toBeNull();
		expect(safePinLabel(12)).toBeNull();
		// Never half an emoji.
		const emoji = safePinLabel('😀'.repeat(200))!;
		expect([...emoji]).toHaveLength(MAX_PIN_LABEL);
		expect(emoji).toBe(`${'😀'.repeat(MAX_PIN_LABEL - 1)}…`);

		const [pin] = parsePins(
			cookieValue([{ kind: 'project', org: ORG, href: '/projects/a', label: 'y'.repeat(300) }]),
			IDS
		);
		expect([...(pin as ResourcePin).label]).toHaveLength(MAX_PIN_LABEL);
	});

	test('keeps each pin once', () => {
		const raw = cookieValue([
			'section:updates',
			project('a', 'First'),
			'section:updates',
			project('a', 'Second'),
			{ kind: 'function', org: ORG, href: '/projects/a', label: 'Other kind' },
			'section:backups',
			'section:updates'
		]);
		expect(parsePins(raw, IDS)).toEqual([
			'section:updates',
			project('a', 'First'),
			{ kind: 'function', org: ORG, href: '/projects/a', label: 'Other kind' },
			'section:backups'
		]);
	});

	test('keeps the first twelve', () => {
		const many = Array.from({ length: 40 }, (_, i) => project(`p${i}`));
		const pins = parsePins(cookieValue(many), IDS);
		expect(pins).toHaveLength(MAX_PINS);
		expect(pins).toEqual(many.slice(0, MAX_PINS));
	});

	test('junk ahead of the real pins does not use up the cap, a flood of it does', () => {
		const some = [...Array.from({ length: 20 }, () => 'section:nope'), 'section:updates'];
		expect(parsePins(cookieValue(some), IDS)).toEqual(['section:updates']);
		const flood = [...Array.from({ length: 500 }, () => 0), 'section:updates'];
		expect(parsePins(cookieValue(flood), IDS)).toEqual([]);
	});

	test('sanitisePins takes any value', () => {
		expect(sanitisePins(undefined, IDS)).toEqual([]);
		expect(sanitisePins('section:updates', IDS)).toEqual([]);
		expect(sanitisePins(['section:updates'], new Set(IDS))).toEqual(['section:updates']);
	});
});

describe('the cookie', () => {
	test('is named, scoped and kept for a year', () => {
		const cookie = pinsCookie(['section:updates', project('a', 'A; b=c')]);
		const [pair, ...attributes] = cookie.split('; ');
		expect(pair!.startsWith(`${PINS_COOKIE}=`)).toBe(true);
		expect(attributes).toEqual(['Path=/', 'Max-Age=31536000', 'SameSite=Lax']);
		// Nothing in a label can end the value or start another attribute.
		expect(pair!.slice(PINS_COOKIE.length + 1)).toMatch(/^[A-Za-z0-9%._~!'()*-]+$/);
		expect(pinsCookie([], { secure: true }).endsWith('; Secure')).toBe(true);
	});

	test('reads back from document.cookie among other cookies', () => {
		const pins: Pin[] = ['section:backups', project('a', 'Café; "quoted"')];
		const header = `sidebar_state=true; ${pinsCookie(pins).split('; ')[0]}; other=1`;
		expect(readPinsCookie(header, IDS)).toEqual(pins);
	});

	test('tells "not set" from "set and empty or broken"', () => {
		expect(readPinsCookie('', IDS)).toBeNull();
		expect(readPinsCookie('sidebar_state=true; not_yoal_nav_pins=x', IDS)).toBeNull();
		expect(readPinsCookie(`${PINS_COOKIE}=%5B%5D`, IDS)).toEqual([]);
		expect(readPinsCookie(`${PINS_COOKIE}=%E0%A4%A`, IDS)).toEqual([]);
		expect(readPinsCookie(`${PINS_COOKIE}=garbage`, IDS)).toEqual([]);
	});

	test('never grows past what a browser stores', () => {
		// Twelve pins of the worst allowed shape encode to far more than one cookie holds.
		const heavy = Array.from({ length: MAX_PINS }, (_, i) => ({
			kind: 'kubernetes' as const,
			org: ORG,
			href: `/kubernetes/${i}${'%'.repeat(200)}`,
			label: 'é'.repeat(MAX_PIN_LABEL)
		}));
		const fitted = fitPins(heavy);
		expect(fitted.length).toBeGreaterThan(0);
		expect(fitted.length).toBeLessThan(MAX_PINS);
		expect(fitted).toEqual(heavy.slice(0, fitted.length));
		expect(pinsCookie(heavy).length).toBeLessThan(4096);
		expect(JSON.parse(serialisePins(heavy))).toEqual(fitted);
	});
});

describe('pinning', () => {
	test('adds at the end, once', () => {
		const first = withPin([], 'section:updates');
		expect(first).toEqual({ pins: ['section:updates'], full: false });
		const second = withPin(first.pins, project('a'));
		expect(second.pins).toEqual(['section:updates', project('a')]);
		expect(withPin(second.pins, project('a', 'Renamed'))).toEqual({
			pins: second.pins,
			full: false
		});
	});

	test('refuses a thirteenth and says so', () => {
		const twelve = Array.from({ length: MAX_PINS }, (_, i) => project(`p${i}`));
		const result = withPin(twelve, 'section:updates');
		expect(result.full).toBe(true);
		expect(result.pins).toEqual(twelve);
	});

	test('removes by identity, not by label', () => {
		const pins: Pin[] = ['section:updates', project('a', 'Old name'), project('b')];
		expect(withoutPin(pins, project('a', 'New name'))).toEqual(['section:updates', project('b')]);
		expect(withoutPin(pins, 'section:updates')).toEqual([project('a', 'Old name'), project('b')]);
		expect(withoutPin(pins, 'section:backups')).toEqual(pins);
	});

	test('keys', () => {
		expect(pinKey('section:updates')).toBe('section:updates');
		expect(pinKey(project('a'))).toBe('project:org_a:/projects/a');
		// The same address in another organisation is another pin.
		expect(pinKey(project('a', 'a', OTHER_ORG))).not.toBe(pinKey(project('a')));
		expect(withPin([project('a')], project('a', 'a', OTHER_ORG)).pins).toHaveLength(2);
		expect(pinSectionId('section:updates')).toBe('updates');
		expect(pinSectionId(project('a'))).toBeNull();
	});

	test('a pane descriptor becomes a pin only when it is pinnable', () => {
		expect(pinFromDescriptor({ id: 'section:updates', label: 'x', href: '/y' }, IDS, ORG)).toBe(
			'section:updates'
		);
		expect(pinFromDescriptor({ id: 'section:nope', label: 'x', href: '/y' }, IDS, ORG)).toBeNull();
		expect(
			pinFromDescriptor({ id: 'database:main', label: 'main', href: '/databases/main' }, IDS, ORG)
		).toEqual({ kind: 'database', org: ORG, href: '/databases/main', label: 'main' });
		// An organisation id that is not one makes no pin.
		expect(
			pinFromDescriptor({ id: 'database:main', label: 'main', href: '/databases/main' }, IDS, '')
		).toBeNull();
		// A deployment pane, an unknown kind, an address elsewhere.
		expect(
			pinFromDescriptor({ id: 'deployment:d1', label: 'd1', href: '/x' }, IDS, ORG)
		).toBeNull();
		expect(
			pinFromDescriptor({ id: 'settings', label: 'Settings', href: '/x' }, IDS, ORG)
		).toBeNull();
		expect(
			pinFromDescriptor({ id: 'project:a', label: 'A', href: '//evil.example' }, IDS, ORG)
		).toBeNull();
	});
});

describe('resolvePins', () => {
	const sections = [
		{ id: 'updates', label: 'Updates', href: '/settings/updates' },
		{ id: 'backups', label: 'Platform backups', href: '/settings/backups' }
	];

	test('labels and addresses of sections come from the registry', () => {
		const rows = resolvePins(['section:backups', project('a', 'Shop')], {
			sections,
			kinds: ['project'],
			org: ORG
		});
		expect(rows).toEqual([
			{
				key: 'section:backups',
				pin: 'section:backups',
				label: 'Platform backups',
				href: '/settings/backups',
				section: 'backups',
				kind: null
			},
			{
				key: 'project:org_a:/projects/a',
				pin: project('a', 'Shop'),
				label: 'Shop',
				href: '/projects/a',
				section: null,
				kind: 'project'
			}
		]);
	});

	test('a section the viewer can no longer see is not shown', () => {
		// `members` is a real section, but not one of this viewer's.
		const rows = resolvePins(['section:members', 'section:updates'], {
			sections,
			kinds: [],
			org: ORG
		});
		expect(rows.map((row) => row.key)).toEqual(['section:updates']);
	});

	test('a resource shows only while its area does', () => {
		const pins: Pin[] = [
			project('a'),
			{ kind: 'function', org: ORG, href: '/functions/f', label: 'f' }
		];
		expect(
			resolvePins(pins, { sections, kinds: ['project'], org: ORG }).map((row) => row.kind)
		).toEqual(['project']);
		expect(resolvePins(pins, { sections, kinds: [], org: ORG })).toEqual([]);
	});

	test('a resource shows only in its own organisation, a section in every one', () => {
		const pins: Pin[] = ['section:updates', project('a', 'Shop'), project('b', 'Blog', OTHER_ORG)];
		const labels = (org: string) =>
			resolvePins(pins, { sections, kinds: ['project'], org }).map((row) => row.label);
		expect(labels(ORG)).toEqual(['Updates', 'Shop']);
		expect(labels(OTHER_ORG)).toEqual(['Updates', 'Blog']);
		expect(labels('org_c')).toEqual(['Updates']);
	});

	test('draws a duplicate once and never more than the cap', () => {
		const twice = resolvePins(['section:updates', 'section:updates'], {
			sections,
			kinds: [],
			org: ORG
		});
		expect(twice).toHaveLength(1);
		const many = Array.from({ length: 30 }, (_, i) => project(`p${i}`));
		expect(resolvePins(many, { sections, kinds: ['project'], org: ORG })).toHaveLength(MAX_PINS);
	});
});

test('pinHrefCovers: the address and the pages below it', () => {
	expect(pinHrefCovers('/projects/a', '/projects/a')).toBe(true);
	expect(pinHrefCovers('/projects/a', '/projects/a/deployments/d1')).toBe(true);
	expect(pinHrefCovers('/projects/a?tab=logs', '/projects/a')).toBe(true);
	expect(pinHrefCovers('/projects/a', '/projects/ab')).toBe(false);
	expect(pinHrefCovers('/projects/a', '/projects')).toBe(false);
});
