<script lang="ts">
	import type { Snippet } from 'svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import { resolve } from '$app/paths';
	import PageTabs, { type PageTab } from '../../_lib/PageTabs.svelte';
	import { viewerSections } from './section-context.js';
	import {
		AREA_LABELS,
		areaOf,
		listedSection,
		section,
		sectionTabs,
		type SectionId
	} from './sections.js';

	/**
	 * The page heading of one Settings or System section, and the only heading the page has: the
	 * sidebar pane and the breadcrumbs already say which area this is, so the area is a one-word
	 * eyebrow here, as it is on Servers. Title and summary come from the section registry; pages add
	 * actions (right-aligned) and, when the summary depends on data, their own description.
	 *
	 * A section that shares its entry with others (`tabOf`) keeps that entry's title and draws the
	 * strip of tabs; the summary is the open tab's own.
	 */
	let {
		id,
		eyebrow,
		title,
		description,
		bordered = true,
		actions,
		children
	}: {
		id: SectionId;
		/** Replaces the area name above the title. */
		eyebrow?: string;
		/** Replaces the registry label. */
		title?: string;
		/** Replaces the registry summary. */
		description?: string;
		/** Draw the bottom rule; turn off when tabs sit directly underneath. */
		bordered?: boolean;
		actions?: Snippet;
		/** Extra detail under the summary (badges, timestamps). */
		children?: Snippet;
	} = $props();

	const entry = $derived(section(id));
	const listed = $derived(listedSection(entry));
	const sections = viewerSections();
	const tabs = $derived(
		sectionTabs(entry, sections()).map((tab): PageTab => ({
			label: tab.tabLabel ?? tab.label,
			path: tab.path,
			href: resolve(tab.href)
		}))
	);
</script>

<!-- The tab strip draws the rule under the heading, so the heading's own rule is dropped. -->
<div>
	<PageHeader
		target={`settings.section.${id}`}
		eyebrow={eyebrow ?? AREA_LABELS[areaOf(entry)]}
		title={title ?? listed.label}
		description={description ?? entry.summary}
		meta={children}
		bordered={bordered && tabs.length < 2}
		children={actions}
	/>
	<PageTabs label={listed.label} {tabs} />
</div>
