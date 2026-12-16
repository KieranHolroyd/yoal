<script lang="ts">
	import PlugIcon from '@lucide/svelte/icons/plug';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import { databaseConnectTabs, type DatabaseEngine } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Tabs from '#lib/components/ui/tabs/index.js';
	import CodeBlock from '../../_lib/CodeBlock.svelte';

	/**
	 * Connect tabs (D410): CLI, URI, .env and Bun/Node/Python/Go, all filled from one revealed
	 * credential. Built in the browser from the reveal, so nothing secret enters page data.
	 */
	let {
		engine,
		url,
		poolerUrl = null,
		caPem = null,
		envPrefix,
		username,
		onAttach,
		class: className = ''
	}: {
		engine: DatabaseEngine;
		url: string;
		poolerUrl?: string | null;
		caPem?: string | null;
		envPrefix?: string;
		/** Shown in the warning so it is clear which role the snippets connect as. */
		username: string;
		/** Opens the existing "attach to a project" flow; hidden when absent. */
		onAttach?: () => void;
		class?: string;
	} = $props();

	const tabs = $derived(databaseConnectTabs({ engine, url, poolerUrl, caPem, envPrefix }));
	let active = $state<string>('cli');
	const current = $derived(tabs.find((tab) => tab.id === active) ?? tabs[0]);
</script>

<div class="space-y-2 {className}">
	<div class="flex flex-wrap items-center justify-between gap-2">
		<p class="text-sm font-medium">Connect</p>
		<Tabs.Root value={active} onValueChange={(value) => (active = value)}>
			<Tabs.List aria-label="Connection snippet">
				{#each tabs as tab (tab.id)}
					<Tabs.Trigger value={tab.id} class="px-2 text-xs">{tab.label}</Tabs.Trigger>
				{/each}
			</Tabs.List>
		</Tabs.Root>
	</div>
	{#if current}
		<CodeBlock label={current.file} code={current.code} />
	{/if}
	<div
		class="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs"
		role="note"
	>
		<TriangleAlertIcon class="mt-0.5 size-3.5 shrink-0 text-warning" />
		<div class="space-y-1">
			<p>
				These snippets hold the password for <span class="font-mono">{username}</span>. Keep
				them out of git, chat and tickets; rotate the credential if one leaks.
			</p>
			{#if onAttach}
				<p class="text-muted-foreground">
					Running on Yoal? Attach the database instead and the app gets these as env at start-up.
					<Button variant="link" size="sm" class="h-auto p-0 text-xs" onclick={onAttach}>
						<PlugIcon class="size-3" />Attach to a project
					</Button>
				</p>
			{/if}
		</div>
	</div>
</div>
