<script lang="ts">
	import { resolve } from '$app/paths';
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import ScrollTextIcon from '@lucide/svelte/icons/scroll-text';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import { formatRelative } from '../../_lib/format.js';
	import type { AiFlowLogEntry } from './ai.js';

	let {
		logs,
		canRead = true,
		title = 'Recent AI output logs',
		description = 'Gateway requests, failures and model server output across your AI routes.',
		onRefresh,
		refreshing = false
	}: {
		logs: AiFlowLogEntry[];
		canRead?: boolean;
		title?: string;
		description?: string;
		onRefresh?: () => void;
		refreshing?: boolean;
	} = $props();

	function levelVariant(severity: string): 'destructive' | 'warning' | 'secondary' | 'outline' {
		if (severity === 'error' || severity === 'fatal') return 'destructive';
		if (severity === 'warn') return 'warning';
		if (severity === 'info') return 'secondary';
		return 'outline';
	}
</script>

<Panel {title} {description} icon={ScrollTextIcon} count={logs.length} flush>
	{#snippet actions()}
		<div class="flex items-center gap-1">
			{#if onRefresh}
				<Button variant="ghost" size="sm" onclick={onRefresh} disabled={refreshing}>
					<RefreshCwIcon class={refreshing ? 'animate-spin' : ''} />
					Refresh
				</Button>
			{/if}
			<Button variant="ghost" size="sm" href={resolve('/(dashboard)/ai/logs')}>
				Open logs
				<ArrowRightIcon />
			</Button>
		</div>
	{/snippet}

	{#if !canRead}
		<p class="px-4 py-4 text-sm text-muted-foreground">
			Your role does not have <code class="font-mono text-xs">logs:read</code> permission.
		</p>
	{:else if logs.length === 0}
		<p class="px-4 py-4 text-sm text-muted-foreground">
			No recent AI output logs in the last 7 days. Failed gateway requests always log here; enable
			metadata or full logging on a policy to capture successful requests too.
		</p>
	{:else}
		<ul class="divide-y">
			{#each logs as entry (entry.id)}
				<li class="flex flex-col gap-1 px-4 py-2.5 text-xs">
					<div class="flex flex-wrap items-center gap-1.5">
						<Badge variant={levelVariant(entry.severity)} class="h-5 px-1.5 font-mono text-[10px] uppercase">
							{entry.severity}
						</Badge>
						<span class="font-mono text-muted-foreground">{entry.scopeName}</span>
						{#if entry.model}
							<Badge variant="outline" class="h-5 px-1.5 font-mono text-[10px]">{entry.model}</Badge>
						{/if}
						{#if entry.status}
							<Badge
								variant={Number(entry.status) >= 500
									? 'destructive'
									: Number(entry.status) >= 400
										? 'warning'
										: 'secondary'}
								class="h-5 px-1.5 font-mono text-[10px]"
							>
								HTTP {entry.status}
							</Badge>
						{/if}
						{#if entry.durationMs}
							<span class="text-muted-foreground tabular-nums">{entry.durationMs}ms</span>
						{/if}
						{#if entry.errorCode}
							<span class="font-mono text-destructive">{entry.errorCode}</span>
						{/if}
						<span class="ml-auto shrink-0 text-muted-foreground">{formatRelative(entry.ts)}</span>
					</div>
					<p class="break-all font-mono text-xs text-foreground/90">{entry.body}</p>
				</li>
			{/each}
		</ul>
	{/if}
</Panel>
