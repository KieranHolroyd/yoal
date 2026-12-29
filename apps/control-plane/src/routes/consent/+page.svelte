<script lang="ts">
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import { onMount } from 'svelte';
	import BotIcon from '@lucide/svelte/icons/bot';
	import { authClient } from '#lib/auth-client.js';
	import AuthShell from '#lib/components/yoal/AuthShell.svelte';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	let clientName = $state('');
	let pending = $state(false);
	let error = $state('');
	// Intentionally seeded once from server data; the user edits it from here.
	// svelte-ignore state_referenced_locally
	let selected = $state(Object.fromEntries(data.scopes.map((s) => [s.scope, s.checked])));
	// svelte-ignore state_referenced_locally
	let orgId = $state(data.defaultOrgId ?? '');

	const selectedCount = $derived(Object.values(selected).filter(Boolean).length);
	const orgPolicy = $derived(data.orgs.find((org) => org.id === orgId)?.mcpGrants ?? 'allow');

	// What Select all ticks: the sign-in scopes are always on, and an organisation that allows only
	// read access ignores the rest, so ticking those would promise access the client never gets.
	const selectable = $derived(
		data.scopes.filter((s) => s.permission && (orgPolicy !== 'read-only' || s.read))
	);
	const allSelected = $derived(
		selectable.length > 0 && selectable.every((s) => selected[s.scope])
	);
	const destructiveSelected = $derived(
		data.scopes.filter((s) => s.destructive && selected[s.scope]).length
	);

	/** Select all, or clear every permission once they are all ticked. */
	function toggleAll() {
		const on = !allSelected;
		if (on) for (const s of selectable) selected[s.scope] = true;
		else for (const s of data.scopes) if (s.permission) selected[s.scope] = false;
	}

	const readable = $derived(data.scopes.filter((s) => s.permission && s.read));
	const readOnlySelected = $derived(
		data.scopes.every((s) => !s.permission || Boolean(selected[s.scope]) === s.read)
	);

	/** Tick every permission that only looks at things, and nothing else. */
	function selectReadOnly() {
		for (const s of data.scopes) if (s.permission) selected[s.scope] = s.read;
	}

	onMount(async () => {
		const { data: client } = await authClient.oauth2.publicClient({
			query: { client_id: data.clientId }
		});
		clientName = (client as { client_name?: string } | null)?.client_name ?? data.clientId;
	});

	async function decide(accept: boolean) {
		pending = true;
		const scope = Object.entries(selected)
			.filter(([, on]) => on)
			.map(([s]) => s)
			.join(' ');
		// Bind the grant to the chosen org before accepting, so the token never resolves elsewhere.
		if (accept && orgId) {
			const response = await fetch('/api/v1/org/mcp-consent', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ clientId: data.clientId, organizationId: orgId })
			}).catch(() => null);
			if (!response?.ok) {
				pending = false;
				const body = (await response?.json().catch(() => ({}))) as { message?: string } | undefined;
				return (error = body?.message ?? 'Could not record the organisation for this grant.');
			}
		}
		const { data: result, error: err } = await authClient.oauth2.consent({ accept, scope });
		pending = false;
		if (err) return (error = err.message ?? 'Consent failed');
		const next = result as { url?: string; redirect_uri?: string } | null;
		window.location.href = next?.url ?? next?.redirect_uri ?? '/';
	}
</script>

<svelte:head>
	<title>Authorize {clientName || 'application'} · Yoal</title>
</svelte:head>

<AuthShell
	eyebrow="Authorization request"
	title="Authorize {clientName || 'application'}"
	description="Choose what this client may do on your behalf. You can revoke access at any time."
	wide
>
	<div class="mb-4 flex items-center gap-3 rounded-xl border bg-card p-3 shadow-xs">
		<span
			class="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground"
		>
			<BotIcon class="size-5" aria-hidden="true" />
		</span>
		<div class="min-w-0">
			<p class="truncate text-sm font-semibold">{clientName || 'Loading client…'}</p>
			<p class="truncate font-mono text-xs text-muted-foreground" title={data.clientId}>
				{data.clientId}
			</p>
		</div>
	</div>

	{#if data.orgs.length > 1}
		<label class="mb-4 grid gap-1.5 text-sm">
			<span class="font-medium">Organisation</span>
			<NativeSelect.Root bind:value={orgId} disabled={pending} class="w-full">
				{#each data.orgs as org (org.id)}
					<NativeSelect.Option value={org.id}>{org.name} · {org.role}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
			<span class="text-xs text-muted-foreground"
				>The client acts only in this organisation, with your role there.</span
			>
		</label>
	{/if}

	{#if orgPolicy === 'block'}
		<Alert.Root variant="destructive" class="mb-4"
			><CircleAlertIcon /><Alert.Description
				>This organisation does not allow new MCP client connections. Ask an admin, or choose
				another organisation.</Alert.Description
			></Alert.Root
		>
	{:else if orgPolicy === 'read-only'}
		<Alert.Root class="mb-4"
			><CircleAlertIcon /><Alert.Description
				>This organisation allows MCP clients read-only access. Anything else you tick is ignored.</Alert.Description
			></Alert.Root
		>
	{/if}

	<!-- `min-w-0`: a fieldset is otherwise never narrower than its longest unbroken line. -->
	<fieldset class="min-w-0 overflow-hidden rounded-xl border bg-card shadow-xs">
		<legend class="sr-only">Requested permissions</legend>
		<div class="flex items-center justify-between gap-3 border-b bg-muted/40 py-1.5 pr-2 pl-3.5">
			<span class="text-xs font-medium text-muted-foreground"
				>Permissions
				<span class="ml-1 font-mono font-normal tabular-nums" aria-live="polite"
					>{selectedCount}/{data.scopes.length}</span
				></span
			>
			<div class="flex shrink-0 items-center gap-1">
				{#if readable.length > 0}
					<Button
						variant="ghost"
						size="xs"
						aria-pressed={readOnlySelected}
						class={readOnlySelected ? 'bg-background shadow-xs ring-1 ring-border' : ''}
						disabled={pending}
						onclick={selectReadOnly}>Read only</Button
					>
				{/if}
				{#if selectable.length > 0}
					<Button variant="ghost" size="xs" disabled={pending} onclick={toggleAll}
						>{allSelected ? 'Clear all' : 'Select all'}</Button
					>
				{/if}
			</div>
		</div>
		<ul class="max-h-80 divide-y overflow-x-hidden overflow-y-auto">
			{#each data.scopes as s (s.scope)}
				<li>
					<label
						for={s.scope}
						class="flex items-start gap-3 px-3.5 py-2.5 transition-colors {s.permission
							? 'cursor-pointer hover:bg-muted/40'
							: 'cursor-not-allowed opacity-55'}"
					>
						<Checkbox
							id={s.scope}
							class="mt-px"
							bind:checked={selected[s.scope]}
							disabled={!s.permission}
						/>
						<span class="min-w-0 flex-1 text-xs">
							<span class="flex flex-wrap items-center gap-x-2 gap-y-1">
								<span class="min-w-0 wrap-anywhere">{s.label ?? s.scope}</span>
								{#if orgPolicy === 'read-only' && s.permission && !s.read}<Badge variant="neutral"
										>read-only org</Badge
									>{/if}
								{#if s.destructive}<Badge variant="danger">destructive</Badge>{/if}
								{#if !s.permission}<Badge variant="neutral">sign-in</Badge>{/if}
							</span>
							{#if s.label}<span class="mt-0.5 block font-mono wrap-anywhere text-muted-foreground"
									>{s.scope}</span
								>{/if}
						</span>
					</label>
				</li>
			{/each}
		</ul>
		{#if destructiveSelected > 0}
			<p class="border-t px-3.5 py-2 text-xs text-destructive" aria-live="polite">
				Includes {destructiveSelected}
				destructive {destructiveSelected === 1 ? 'permission' : 'permissions'}, such as deleting
				things.
			</p>
		{/if}
	</fieldset>

	{#if error}<Alert.Root variant="destructive" class="mt-4"
			><CircleAlertIcon /><Alert.Description>{error}</Alert.Description></Alert.Root
		>{/if}

	<div class="mt-6 grid grid-cols-2 gap-3">
		<Button
			variant="outline"
			size="lg"
			class="h-10"
			disabled={pending}
			onclick={() => decide(false)}>Deny</Button
		>
		<Button size="lg" class="h-10" disabled={pending || orgPolicy === 'block'} onclick={() => decide(true)}
			>Allow access</Button
		>
	</div>

	{#snippet footer()}
		Tokens are limited to the intersection of these permissions and your role, and can be revoked at
		any time.
	{/snippet}
</AuthShell>
