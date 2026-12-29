import { getContext, setContext } from 'svelte';
import { areaSections, type SettingsSubnavData } from './subnav.js';
import type { Section } from './sections.js';

/**
 * The sections this person may open, for the tab strip a section's header draws (D525). Provided by
 * the dashboard layout from its own data: a page may return a `can` of its own, which says nothing
 * about which sections the viewer may open.
 */
const KEY = Symbol('yoal.viewer-sections');

export function provideViewerSections(source: () => SettingsSubnavData): void {
	setContext(KEY, (): Section[] => {
		const data = source();
		return [...areaSections('settings', data), ...areaSections('platform', data)];
	});
}

export function viewerSections(): () => Section[] {
	return getContext<(() => Section[]) | undefined>(KEY) ?? (() => []);
}
