<script lang="ts">
	import type { Component, Snippet } from 'svelte';
	import InboxIcon from '@lucide/svelte/icons/inbox';
	import * as Empty from '#lib/components/ui/empty/index.js';

	/**
	 * The one empty state of the dashboard (D366): an icon, a title, an optional description, then
	 * optional steps (a numbered list, a snippet, a setting to change) and optional actions.
	 */
	let {
		title,
		description,
		icon: Icon = InboxIcon,
		compact = false,
		steps,
		children
	}: {
		title: string;
		description?: string;
		icon?: Component<{ class?: string }>;
		compact?: boolean;
		/**
		 * How to get out of the empty state, drawn left-aligned under the description: a numbered
		 * list (`EmptySteps`), a command, or the switch that turns a feature on.
		 */
		steps?: Snippet;
		/** Actions, drawn in a row under everything else. */
		children?: Snippet;
	} = $props();
</script>

<Empty.Root class="border border-dashed {compact ? 'py-8' : 'py-12'}">
	<Empty.Header>
		<Empty.Media variant="icon">
			<Icon />
		</Empty.Media>
		<Empty.Title>{title}</Empty.Title>
		{#if description}<Empty.Description>{description}</Empty.Description>{/if}
	</Empty.Header>
	{#if steps}
		<div class="w-full max-w-2xl min-w-0 text-left text-sm">{@render steps()}</div>
	{/if}
	{#if children}
		<Empty.Content class="flex-row flex-wrap justify-center">{@render children()}</Empty.Content>
	{/if}
</Empty.Root>
