<script lang="ts">
	import ArrowUpRightIcon from '@lucide/svelte/icons/arrow-up-right';
	import BotIcon from '@lucide/svelte/icons/bot';
	import LinkIcon from '@lucide/svelte/icons/link';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import {
		MCP_CLIENT_KINDS,
		MCP_TEST_PROMPT,
		mcpClients,
		mcpTextParts,
		type McpClient
	} from '#lib/mcp-clients.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import CodeBlock from '../../../_lib/CodeBlock.svelte';
	import Panel from '../../../_lib/Panel.svelte';
	import SettingsHeader from '../../_lib/SettingsHeader.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const clients = $derived(mcpClients(data.mcp.url));
	const groups = $derived(
		MCP_CLIENT_KINDS.map((group) => ({
			...group,
			clients: clients.filter((client) => client.kind === group.kind)
		}))
	);
	/** Kept in the address, so a guide can be shared and the back button works. */
	const client = $derived(
		clients.find((entry) => entry.id === page.url.searchParams.get('client')) ?? clients[0]!
	);

	function guideHref(entry: McpClient): string {
		return `${resolve('/(dashboard)/settings/connected-apps/connect')}?client=${entry.id}`;
	}

	function choose(id: string) {
		const entry = clients.find((item) => item.id === id);
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- guideHref() resolves the route
		if (entry) goto(guideHref(entry), { reset: false });
	}
</script>

{#snippet rich(text: string)}
	{#each mcpTextParts(text) as part, index (index)}{#if part.kind === 'bold'}<strong
				class="font-medium text-foreground">{part.value}</strong
			>{:else if part.kind === 'code'}<code
				class="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em] wrap-anywhere"
				>{part.value}</code
			>{:else}{part.value}{/if}{/each}
{/snippet}

<SettingsHeader id="connect-ai" />

{#if !data.mcp.available}
	<Notice tone="warning" title="This install has no HTTPS address yet">
		AI apps connect over HTTPS only. Set up a domain and HTTPS under System → Web address &amp;
		HTTPS, then come back here.
	</Notice>
{:else}
	{#if data.mcp.grants === 'block'}
		<Notice tone="warning" title="This organisation blocks new AI connections">
			An admin can allow them under Settings → People &amp; access → Single sign-on, in the MCP
			clients setting.
		</Notice>
	{:else if data.mcp.grants === 'read-only'}
		<Notice title="This organisation allows read-only access">
			A connected app can look things up here, but not change anything, whatever you tick when you
			approve it.
		</Notice>
	{/if}

	<Panel
		title="Your MCP address"
		icon={LinkIcon}
		description="Every app below needs this one address. Most of them sign you in when they connect, so there is no key to create."
	>
		<div class="flex items-center gap-2 rounded-md border bg-muted/50 py-1.5 pr-1.5 pl-3">
			<code class="min-w-0 flex-1 truncate font-mono text-sm" title={data.mcp.url}
				>{data.mcp.url}</code
			>
			<CopyButton value={data.mcp.url} label="Copy" variant="ghost" />
		</div>
	</Panel>

	<div class="grid min-w-0 items-start gap-6 lg:grid-cols-[15rem_minmax(0,1fr)]">
		<!-- Narrow screens get a select, so the guide stays next to the choice. -->
		<label class="grid gap-1.5 text-sm lg:hidden">
			<span class="font-medium">Which app?</span>
			<NativeSelect.Root
				class="w-full"
				value={client.id}
				onchange={(event) => choose(event.currentTarget.value)}
			>
				{#each groups as group (group.kind)}
					<NativeSelect.OptGroup label={group.label}>
						{#each group.clients as entry (entry.id)}
							<NativeSelect.Option value={entry.id}
								>{entry.name} · {entry.detail}</NativeSelect.Option
							>
						{/each}
					</NativeSelect.OptGroup>
				{/each}
			</NativeSelect.Root>
		</label>
		<nav aria-label="AI apps" class="hidden space-y-4 lg:block">
			{#each groups as group (group.kind)}
				<div>
					<p class="px-2.5 pb-1 text-xs font-medium text-muted-foreground">{group.label}</p>
					<ul class="space-y-0.5">
						{#each group.clients as entry (entry.id)}
							{@const active = entry.id === client.id}
							<li>
								<!-- eslint-disable svelte/no-navigation-without-resolve -- guideHref() resolves the route -->
								<a
									href={guideHref(entry)}
									data-sveltekit-reset="false"
									aria-current={active ? 'true' : undefined}
									class="block rounded-md px-2.5 py-1.5 transition-colors {active
										? 'bg-muted'
										: 'hover:bg-muted/50'}"
								>
									<span class="block text-sm font-medium">{entry.name}</span>
									<span class="block text-xs text-muted-foreground">{entry.detail}</span>
								</a>
								<!-- eslint-enable svelte/no-navigation-without-resolve -->
							</li>
						{/each}
					</ul>
				</div>
			{/each}
		</nav>

		<div class="min-w-0 space-y-6">
			<Panel title="Connect {client.name}" icon={BotIcon} description={client.detail}>
				{#snippet actions()}
					{#if client.needsKey}
						<Button size="sm" variant="outline" href={resolve('/(dashboard)/settings/api-keys')}
							>Create an API key</Button
						>
					{/if}
					{#if client.install}
						<!-- eslint-disable svelte/no-navigation-without-resolve -- opens the app through its own link scheme -->
						<Button size="sm" href={client.install.href}>{client.install.label}</Button>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					{/if}
				{/snippet}
				<div class="space-y-5">
					{#if client.hosted && data.mcp.privateAddress}
						<Notice tone="warning" title="{client.name} cannot reach this address">
							{client.name} connects from its own servers, and this address only works on your network.
							Use a terminal agent or an editor on this network instead.
						</Notice>
					{/if}
					{#if !data.mcp.registration && !client.needsKey}
						<Notice title="Automatic registration is off on this install">
							Apps that do not publish their own identity cannot connect. If sign-in fails, ask
							whoever runs this install to turn on <code class="font-mono">YOAL_MCP_ALLOW_DCR</code
							>.
						</Notice>
					{/if}
					<ol class="space-y-5">
						{#each client.steps as step, index (`${client.id}-${index}`)}
							<li class="flex gap-3">
								<span
									class="flex size-6 shrink-0 items-center justify-center rounded-full border font-mono text-xs"
									aria-hidden="true">{index + 1}</span
								>
								<div class="min-w-0 flex-1 space-y-2.5 pt-0.5">
									<p class="text-sm text-pretty text-muted-foreground">{@render rich(step.text)}</p>
									{#if step.code}
										<CodeBlock
											code={step.code.value}
											label={step.code.label}
											lang={step.code.lang}
										/>
									{/if}
								</div>
							</li>
						{/each}
					</ol>
					{#if client.note}
						<p class="border-t pt-4 text-sm text-pretty text-muted-foreground">
							{@render rich(client.note)}
						</p>
					{/if}
				</div>
				{#snippet footer()}
					<span class="flex flex-wrap items-center gap-x-4 gap-y-1">
						<span>Menus in these apps change often.</span>
						{#if client.docsUrl}
							<a
								href={client.docsUrl}
								target="_blank"
								rel="external noreferrer"
								class="inline-flex items-center gap-0.5 underline underline-offset-4 hover:text-foreground"
								>{client.name}’s own guide<ArrowUpRightIcon class="size-3" aria-hidden="true" /></a
							>
						{/if}
					</span>
				{/snippet}
			</Panel>

			<Panel title="Check it works" description="Ask the app this first. It changes nothing.">
				<CodeBlock code={MCP_TEST_PROMPT} label="prompt" lang="text" />
				{#snippet footer()}
					<span>
						A connected app can never do more than your own role.
						<a
							href={resolve('/(dashboard)/docs/[...slug]', { slug: 'clients/mcp' })}
							class="underline underline-offset-4 hover:text-foreground">What it can do</a
						>
						·
						<a
							href={resolve('/(dashboard)/settings/connected-apps')}
							class="underline underline-offset-4 hover:text-foreground"
							>See or disconnect your apps</a
						>
					</span>
				{/snippet}
			</Panel>
		</div>
	</div>
{/if}
