<script lang="ts">
	import { enhance } from '$app/forms';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import ServerCogIcon from '@lucide/svelte/icons/server-cog';
	import type { NodeEnvView } from '@yoal/core';
	import { notify } from '#lib/actions.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Panel from '../../_lib/Panel.svelte';

	/**
	 * Platform → Environment → Values → Nodes: each node's agent.env (agent, builder, pipeline runner), as a fleet
	 * default and per-node overrides. A node's agent fetches its values and restarts itself to apply
	 * them; if it does not come back, its helper puts the previous file back.
	 */
	let {
		scope,
		nodes,
		view,
		settings
	}: {
		scope: string;
		nodes: Array<{ id: string; name: string }>;
		view: NodeEnvView;
		settings: Array<{
			key: string;
			component: 'agent' | 'builder' | 'pipelines';
			label: string;
			description: string;
			input: 'text' | 'number' | 'select' | 'secret' | 'file';
			options: readonly { value: string; label: string }[] | null;
			placeholder: string | null;
			defaultText: string;
		}>;
	} = $props();

	const GROUPS = [
		{ id: 'agent', title: 'Agent' },
		{ id: 'builder', title: 'Builds' },
		{ id: 'pipelines', title: 'Pipelines' }
	] as const;
	let saving = $state(false);

	function pick(value: string) {
		const url = new URL(page.url.href);
		if (value === 'fleet') url.searchParams.delete('node');
		else url.searchParams.set('node', value);
		void goto(url, { replace: true });
	}

	function fallback(key: string, defaultText: string): string {
		const inherited = view.inherited[key];
		return inherited !== undefined ? `Fleet — ${inherited}` : `Default — ${defaultText}`;
	}

	const reportTone = (outcome: string) =>
		outcome === 'applied' || outcome === 'unchanged' ? 'success' : outcome === 'pending' ? 'info' : 'danger';
</script>

<Panel
	title="Nodes"
	icon={ServerCogIcon}
	description="What each node's agent, builder and pipeline runner read from its agent.env. Set a fleet default, then override it for one node. A node applies its settings within a minute and restarts its agent; the agent flags in Platform → Environment → Switches (platform logs, request logs, OTLP, PITR) follow automatically."
>
	{#snippet actions()}
		<NativeSelect.Root class="w-56" value={scope} onchange={(event) => pick(event.currentTarget.value)} aria-label="Which settings">
			<NativeSelect.Option value="fleet">Every node (fleet default)</NativeSelect.Option>
			{#each nodes as node (node.id)}<NativeSelect.Option value={node.id}>{node.name}</NativeSelect.Option>{/each}
		</NativeSelect.Root>
	{/snippet}

	{#if view.lastReport}
		<p class="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
			<Badge variant={reportTone(view.lastReport.outcome)}>{view.lastReport.outcome}</Badge>
			{view.lastReport.digest === view.expectedDigest ? 'Running these settings' : 'Not yet running the latest settings'} · last report
			{new Date(view.lastReport.at).toLocaleString('en-GB')}
			{#if view.lastReport.message}— {view.lastReport.message}{/if}
		</p>
	{/if}

	<form
		method="POST"
		action="?/saveNodeEnv"
		class="space-y-6"
		use:enhance={() => {
			saving = true;
			return async ({ result, update }) => {
				saving = false;
				notify(result);
				await update({ reset: false });
			};
		}}
	>
		<input type="hidden" name="scope" value={scope} />
		{#each GROUPS as group (group.id)}
			<fieldset class="space-y-3">
				<legend class="text-sm font-medium">{group.title}</legend>
				<div class="grid gap-4 md:grid-cols-2">
					{#each settings.filter((setting) => setting.component === group.id) as setting (setting.key)}
						{@const isSet = view.secretsSet.includes(setting.key)}
						<Field.Field class={setting.input === 'file' ? 'md:col-span-2' : ''}>
							<Field.Label for={`node-${setting.key}`} class="flex items-center gap-2">
								{setting.label}
								{#if setting.input === 'secret' || setting.input === 'file'}
									<Badge variant={isSet ? 'success' : 'outline'}><KeyRoundIcon class="size-3" />{isSet ? 'set' : 'not set'}</Badge>
								{/if}
							</Field.Label>
							{#if setting.input === 'select' && setting.options}
								<NativeSelect.Root id={`node-${setting.key}`} name={setting.key} class="w-full" value={view.values[setting.key] ?? ''}>
									<NativeSelect.Option value="">{fallback(setting.key, setting.defaultText)}</NativeSelect.Option>
									{#each setting.options as option (option.value)}<NativeSelect.Option value={option.value}>{option.label}</NativeSelect.Option>{/each}
								</NativeSelect.Root>
							{:else if setting.input === 'file'}
								<Textarea id={`node-${setting.key}`} name={setting.key} rows={3} class="font-mono text-xs" placeholder={isSet ? 'Leave empty to keep the saved file' : ''} />
							{:else}
								<Input
									id={`node-${setting.key}`}
									name={setting.key}
									type={setting.input === 'secret' ? 'password' : 'text'}
									inputmode={setting.input === 'number' ? 'numeric' : undefined}
									autocomplete="off"
									value={setting.input === 'secret' ? '' : (view.values[setting.key] ?? '')}
									placeholder={setting.input === 'secret' ? (isSet ? 'Leave blank to keep it' : '') : (setting.placeholder ?? fallback(setting.key, setting.defaultText))}
								/>
							{/if}
							<Field.Description>{setting.description}</Field.Description>
							{#if (setting.input === 'secret' || setting.input === 'file') && isSet}
								<label class="flex items-center gap-2 text-xs text-muted-foreground">
									<input type="checkbox" name={`clear:${setting.key}`} value="1" class="size-3.5" /> Remove it
								</label>
							{/if}
						</Field.Field>
					{/each}
				</div>
			</fieldset>
		{/each}
		<div class="flex items-center justify-between gap-3">
			<p class="text-xs text-muted-foreground">
				{scope === 'fleet' ? 'An empty field uses the default.' : 'An empty field uses the fleet default.'} Saving needs no restart here: each agent restarts itself.
			</p>
			<Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save'}</Button>
		</div>
	</form>
</Panel>
