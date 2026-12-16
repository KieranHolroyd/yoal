<script lang="ts">
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import HardwareBadge from './HardwareBadge.svelte';
	import { findRoute, hardwareSuffix, routeGroups, type RouteChoices } from './ai.js';

	/**
	 * Picks a gateway route (`model`): shared models, servers, aliases and allowlisted provider
	 * models, narrowed by task, with a typed fallback for provider models that are not listed.
	 */
	let {
		id,
		name,
		value = $bindable(''),
		choices,
		task,
		required = false,
		extra = [],
		hardware = true
	}: {
		id: string;
		name?: string;
		value?: string;
		choices: RouteChoices;
		task?: string;
		required?: boolean;
		/** Extra routes offered first, e.g. a default that is not enabled yet. */
		extra?: string[];
		/** Show where the chosen route runs (CPU, GPU, provider) and its large-on-CPU warning (D463). */
		hardware?: boolean;
	} = $props();

	const CUSTOM = '__custom__';
	const groups = $derived(routeGroups(choices, task));
	const known = $derived(
		new Set([...extra, ...groups.flatMap((group) => group.items.map((item) => item.route))])
	);
	const picked = $derived(hardware ? findRoute(choices, value) : null);
	let custom = $state(false);
	let selected = $state('');

	$effect.pre(() => {
		if (custom) return;
		if (value && !known.has(value)) {
			custom = true;
		} else {
			selected = value;
		}
	});

	function onSelect(next: string) {
		if (next === CUSTOM) {
			custom = true;
			value = '';
			return;
		}
		selected = next;
		value = next;
	}
</script>

{#if custom}
	<div class="flex gap-2">
		<Input
			{id}
			{name}
			bind:value
			{required}
			placeholder="openai/gpt-4o-mini"
			class="font-mono text-sm"
			autocomplete="off"
		/>
		<button
			type="button"
			class="shrink-0 text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
			onclick={() => {
				custom = false;
				onSelect(groups[0]?.items[0]?.route ?? extra[0] ?? '');
			}}
		>
			Pick from list
		</button>
	</div>
{:else}
	<NativeSelect.Root
		{id}
		{name}
		value={selected}
		onchange={(event) => onSelect((event.currentTarget as HTMLSelectElement).value)}
		class="w-full font-mono text-sm"
		{required}
	>
		<NativeSelect.Option value="" disabled>Choose a model…</NativeSelect.Option>
		{#each extra.filter((route) => !groups.some( (group) => group.items.some((item) => item.route === route) )) as route (route)}
			<NativeSelect.Option value={route}>{route}</NativeSelect.Option>
		{/each}
		{#each groups as group (group.label)}
			<NativeSelect.OptGroup label={group.label}>
				{#each group.items as item (item.route)}
					<NativeSelect.Option value={item.route}
						>{item.route}{hardware ? hardwareSuffix(item.hardware) : ''}</NativeSelect.Option
					>
				{/each}
			</NativeSelect.OptGroup>
		{/each}
		<NativeSelect.Option value={CUSTOM}>Type a route…</NativeSelect.Option>
	</NativeSelect.Root>
{/if}
{#if picked?.hardware || picked?.warning}
	<div class="mt-1.5 flex flex-wrap items-center gap-2">
		<HardwareBadge hardware={picked.hardware} />
		{#if picked.warning}
			<p class="text-xs text-warning">{picked.warning}</p>
		{/if}
	</div>
{/if}
