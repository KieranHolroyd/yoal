<script lang="ts">
	import { browser } from '$app/env';
	import { page } from '$app/state';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Kbd } from '#lib/components/ui/kbd/index.js';
	import {
		shortcutClaimed,
		shortcutGroupsFor,
		shortcutKeyLabel,
		typingTarget,
		type ShortcutGroup,
		type ShortcutViewer
	} from '#lib/nav/shortcut-owners.js';
	import { shortcutsOverlay } from './palette-state.svelte.js';

	/**
	 * Every keyboard shortcut, from the one registry (`lib/nav/shortcut-owners.ts`, D362). Opened
	 * with `?` anywhere a tool has not taken the key (the Logs Explorer keeps it for its own help),
	 * or from the account menu. The groups that work on the current page come first.
	 */
	let { viewer }: { viewer: ShortcutViewer } = $props();

	const mac = browser && /Mac|iPhone|iPad/.test(navigator.platform);
	const groups = $derived(
		shortcutsOverlay.open ? shortcutGroupsFor(page.url.pathname, viewer) : null
	);

	function onkeydown(event: KeyboardEvent) {
		if (event.key !== '?' || event.metaKey || event.ctrlKey || event.altKey) return;
		if (event.defaultPrevented || event.repeat || typingTarget(event.target)) return;
		if (shortcutsOverlay.open) {
			event.preventDefault();
			shortcutsOverlay.open = false;
			return;
		}
		// Behind another dialog the key is that dialog's.
		if (document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"]')) return;
		if (shortcutClaimed('help')) return;
		event.preventDefault();
		shortcutsOverlay.open = true;
	}
</script>

<svelte:window {onkeydown} />

{#snippet section(group: ShortcutGroup)}
	<section aria-labelledby="shortcuts-{group.id}" class="break-inside-avoid pb-5">
		<h3 id="shortcuts-{group.id}" class="text-sm font-medium">{group.label}</h3>
		{#if group.where}
			<p class="text-xs text-muted-foreground">{group.where}</p>
		{/if}
		<dl class="mt-2 space-y-1.5 text-sm">
			{#each group.shortcuts as shortcut (shortcut.label)}
				<div class="flex items-center justify-between gap-3">
					<dt class="min-w-0 text-muted-foreground">{shortcut.label}</dt>
					<dd class="flex shrink-0 gap-1">
						{#each shortcut.keys as key, k (k)}<Kbd>{shortcutKeyLabel(key, mac)}</Kbd>{/each}
					</dd>
				</div>
			{/each}
		</dl>
	</section>
{/snippet}

<Dialog.Root bind:open={shortcutsOverlay.open}>
	<Dialog.Content class="max-h-[min(85svh,44rem)] overflow-y-auto sm:max-w-3xl">
		<Dialog.Header>
			<Dialog.Title>Keyboard shortcuts</Dialog.Title>
			<Dialog.Description>
				Single keys work when you are not typing in a field. Press <Kbd>?</Kbd> again or
				<Kbd>esc</Kbd> to close.
			</Dialog.Description>
		</Dialog.Header>
		{#if groups}
			<div class="gap-8 sm:columns-2">
				{#each groups.here as group (group.id)}{@render section(group)}{/each}
			</div>
			{#if groups.elsewhere.length > 0}
				<details class="border-t pt-4">
					<summary class="cursor-pointer text-sm font-medium text-muted-foreground">
						On other pages
					</summary>
					<div class="mt-4 gap-8 sm:columns-2">
						{#each groups.elsewhere as group (group.id)}{@render section(group)}{/each}
					</div>
				</details>
			{/if}
		{/if}
	</Dialog.Content>
</Dialog.Root>
