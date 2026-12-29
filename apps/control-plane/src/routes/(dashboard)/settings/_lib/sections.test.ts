import { describe, expect, test } from 'bun:test';
import { MAIN_NAV, allMainNavItems } from '../../_lib/nav/main-nav.ts';
import {
	AREA_GROUPS,
	GROUP_LABELS,
	SECTIONS,
	areaForPath,
	listedSection,
	section,
	sectionForPath,
	sectionTabs,
	visibleSections
} from './sections.ts';

describe('the menus', () => {
	test('no two entries a person sees together share a name', () => {
		const main = allMainNavItems().map((item) => item.label);
		expect(new Set(main).size).toBe(main.length);
		for (const groups of Object.values(AREA_GROUPS)) {
			const labels = SECTIONS.filter((entry) => !entry.tabOf && groups.includes(entry.group)).map(
				(entry) => entry.label
			);
			expect(new Set(labels).size).toBe(labels.length);
		}
	});

	test('no group is longer than six entries, and none is empty', () => {
		for (const group of MAIN_NAV) {
			expect(group.items.length).toBeGreaterThan(0);
			expect(group.items.length).toBeLessThanOrEqual(6);
		}
		for (const group of Object.keys(GROUP_LABELS)) {
			const listed = SECTIONS.filter((entry) => entry.group === group && !entry.tabOf);
			expect(listed.length).toBeGreaterThan(0);
			expect(listed.length).toBeLessThanOrEqual(6);
		}
	});

	test('every address belongs to one section', () => {
		const paths = SECTIONS.map((entry) => entry.path);
		expect(new Set(paths).size).toBe(paths.length);
	});
});

describe('tabs', () => {
	const tabs = SECTIONS.filter((entry) => entry.tabOf);

	test('a tab belongs to a listed section in the same group, and both name their tab', () => {
		for (const tab of tabs) {
			const owner = section(tab.tabOf!);
			expect(owner.tabOf).toBeUndefined();
			expect(owner.group).toBe(tab.group);
			expect(tab.tabLabel).toBeTruthy();
			expect(owner.tabLabel).toBeTruthy();
		}
	});

	// Otherwise a tab someone may open would have no way in from the sidebar.
	test('whoever may open a tab may open the section it belongs to', () => {
		for (const tab of tabs) {
			const owner = section(tab.tabOf!);
			if (owner.anyPermission)
				for (const permission of tab.anyPermission ?? [])
					expect(owner.anyPermission).toContain(permission);
			if (owner.platform) expect(tab.platform).toBe(owner.platform);
			if (owner.ownerOnly) expect(tab.ownerOnly).toBe(true);
		}
	});

	test('the strip leads with the section itself, and holds only what the viewer may open', () => {
		const member = visibleSections({
			owner: false,
			permissions: ['sso:read'],
			platform: { view: false, administer: false, storage: false, ha: false, updates: false }
		});
		expect(sectionTabs(section('sso'), member).map((entry) => entry.id)).toEqual([
			'members',
			'sso'
		]);
		expect(sectionTabs(section('account'), member)).toEqual([]);
	});
});

describe('which section a URL belongs to', () => {
	test.each([
		['/settings', 'general', 'general'],
		['/settings/export', 'export', 'general'],
		['/settings/access', 'access', 'members'],
		['/settings/access/requests', 'access-requests', 'members'],
		['/settings/access/service-accounts', 'service-accounts', 'members'],
		['/settings/access-policies', 'access-policies', 'access-policies'],
		['/settings/maintenance/operations/op_1', 'maintenance', 'maintenance'],
		['/settings/metrics', 'metrics', 'telemetry'],
		['/capacity', 'nodes', 'nodes'],
		['/fleet', 'nodes', 'nodes']
	])('%s is %s, listed as %s', (path, id, listed) => {
		const entry = sectionForPath(path)!;
		expect(entry.id as string).toBe(id);
		expect(listedSection(entry).id as string).toBe(listed);
	});

	test('an address in no section still opens the right pane, or none', () => {
		expect(areaForPath('/settings/unknown')).toBe('settings');
		expect(areaForPath('/projects/shop')).toBeNull();
	});
});
