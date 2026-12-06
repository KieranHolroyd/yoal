<script lang="ts">
	import type { AiSharedModelView } from '@yoal/contracts';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { runAction } from '#lib/actions.js';
	import { aiStatusTone, engineLabel, IDLE_LABELS, taskLabel } from './ai.js';

	/**
	 * Platform-run models every organisation may call through the gateway (AI9, AI29). Operators
	 * turn them on or off per organisation; everyone else sees whether they are available.
	 */
	let {
		shared,
		canToggle,
		action = '?/toggleShared'
	}: { shared: AiSharedModelView[]; canToggle: boolean; action?: string } = $props();

	let pending = $state<string | null>(null);

	async function toggle(item: AiSharedModelView, enabled: boolean) {
		pending = item.serverId;
		await runAction(action, { serverId: item.serverId, enabled: enabled ? '1' : '0' });
		pending = null;
	}
</script>

<ul class="divide-y">
	{#each shared as item (item.serverId)}
		<li class="flex items-center gap-4 px-4 py-3">
			<div class="min-w-0 flex-1 space-y-1">
				<div class="flex flex-wrap items-center gap-2">
					<code class="font-mono text-sm font-medium">{item.routeName}</code>
					<StatusBadge status={item.status} tone={aiStatusTone(item.status)} />
					{#if item.defaultShared}<Badge variant="outline">Default</Badge>{/if}
				</div>
				<p class="text-xs text-muted-foreground">
					{item.tasks.map(taskLabel).join(' · ')} · {engineLabel(item.engine)} · {IDLE_LABELS[
						item.idleMode
					] ?? item.idleMode}
				</p>
			</div>
			{#if canToggle}
				<Switch
					checked={item.enabledForOrg}
					disabled={pending === item.serverId}
					onCheckedChange={(value) => toggle(item, value)}
					aria-label={`Allow ${item.routeName} for this organisation`}
				/>
			{:else}
				<Badge variant={item.enabledForOrg ? 'success' : 'secondary'}>
					{item.enabledForOrg ? 'Available' : 'Off'}
				</Badge>
			{/if}
		</li>
	{/each}
</ul>
