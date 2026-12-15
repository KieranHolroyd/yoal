<script lang="ts">
	import type { Snippet } from 'svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import { AREA_LABELS, areaOf, section, type SectionId } from './sections.js';

	/**
	 * The page heading of one Settings or Platform section, and the only heading the page has: the
	 * sidebar pane and the breadcrumbs already say which area this is, so the area is a one-word
	 * eyebrow here, as it is on Nodes. Title and summary come from the section registry; pages add
	 * actions (right-aligned) and, when the summary depends on data, their own description.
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
</script>

<PageHeader
	target={`settings.section.${id}`}
	eyebrow={eyebrow ?? AREA_LABELS[areaOf(entry)]}
	title={title ?? entry.label}
	description={description ?? entry.summary}
	meta={children}
	{bordered}
	children={actions}
/>
