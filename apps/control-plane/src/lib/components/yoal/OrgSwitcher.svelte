<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import Building2Icon from '@lucide/svelte/icons/building-2';
	import CheckIcon from '@lucide/svelte/icons/check';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import CreateOrgDialog from './CreateOrgDialog.svelte';
	import ChevronsUpDownIcon from '@lucide/svelte/icons/chevrons-up-down';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Sidebar from '#lib/components/ui/sidebar/index.js';
	import Logo from './Logo.svelte';

	interface Org {
		id: string;
		name: string;
		slug: string;
		role: string;
	}

	let {
		current,
		orgs,
		canCreate = false,
		platformAdmin = false,
		variant = 'header',
		role
	}: {
		current: { id: string; name: string };
		orgs: Org[];
		/** `sidebar` is the dashboard sidebar's first row: the logo, the organisation and your role. */
		variant?: 'header' | 'sidebar';
		/** Your role in the current organisation, shown in the sidebar row. */
		role?: string;
		/** Offer "Create organisation" (docs/ORGANISATIONS.md O5); the server checks again. */
		canCreate?: boolean;
		platformAdmin?: boolean;
	} = $props();

	let creating = $state(false);

	let switching = $state<string | null>(null);
	let error = $state('');

	/** Ask the server to move the session, then re-run every load with the new org (IAM.md I5). */
	async function switchTo(orgId: string) {
		if (orgId === current.id || switching) return;
		switching = orgId;
		error = '';
		try {
			const response = await fetch('/api/v1/org/switch', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ organizationId: orgId })
			});
			if (!response.ok) {
				const body = (await response.json().catch(() => ({}))) as { message?: string };
				error = body.message ?? 'Could not switch organisation.';
				return;
			}
			await goto(`${page.url.pathname}${page.url.search}`, { invalidateAll: true });
		} catch {
			error = 'Could not switch organisation. Check your connection and try again.';
		} finally {
			switching = null;
		}
	}
</script>

<DropdownMenu.Root>
	<DropdownMenu.Trigger>
		{#snippet child({ props })}
			{#if variant === 'sidebar'}
				<Sidebar.MenuButton
					size="lg"
					tooltipContent={current.name}
					class="data-open:bg-sidebar-accent data-open:text-sidebar-accent-foreground"
					title="Switch organisation"
					data-yoal-target="nav.organisation"
					{...props}
				>
					<Logo wordmark={false} class="shrink-0" />
					<span class="grid flex-1 text-left text-sm leading-tight">
						<span class="truncate font-semibold">{current.name}</span>
						<span class="truncate text-xs text-muted-foreground capitalize"
							>{role ?? 'Organisation'}</span
						>
					</span>
					<ChevronsUpDownIcon class="ml-auto size-4 text-muted-foreground" />
				</Sidebar.MenuButton>
			{:else}
				<Button
					variant="ghost"
					size="sm"
					class="h-8 max-w-52 gap-1.5 px-2 font-normal"
					disabled={switching !== null}
					title="Switch organisation"
					{...props}
				>
					<Building2Icon class="size-4 shrink-0 text-muted-foreground" />
					<span class="truncate">{current.name}</span>
					<ChevronsUpDownIcon class="size-3.5 shrink-0 text-muted-foreground" />
				</Button>
			{/if}
		{/snippet}
	</DropdownMenu.Trigger>
	<DropdownMenu.Content align={variant === 'sidebar' ? 'start' : 'end'} class="w-60">
		<DropdownMenu.Label class="text-xs text-muted-foreground">Organisations</DropdownMenu.Label>
		{#each orgs as org (org.id)}
			<DropdownMenu.Item
				disabled={switching !== null}
				onSelect={() => switchTo(org.id)}
				class="gap-2"
			>
				<span class="min-w-0 flex-1 truncate">{org.name}</span>
				<span class="text-xs text-muted-foreground capitalize">{org.role}</span>
				{#if org.id === current.id}
					<CheckIcon class="size-4 shrink-0" />
				{:else}
					<span class="size-4 shrink-0"></span>
				{/if}
			</DropdownMenu.Item>
		{/each}
		{#if canCreate}
			<DropdownMenu.Separator />
			<DropdownMenu.Item onSelect={() => (creating = true)} class="gap-2">
				<PlusIcon class="size-4 shrink-0 text-muted-foreground" />
				<span>Create organisation</span>
			</DropdownMenu.Item>
		{/if}
		{#if error}
			<DropdownMenu.Separator />
			<p class="px-2 py-1.5 text-xs text-destructive">{error}</p>
		{/if}
	</DropdownMenu.Content>
</DropdownMenu.Root>

{#if canCreate}
	<CreateOrgDialog bind:open={creating} {platformAdmin} />
{/if}
