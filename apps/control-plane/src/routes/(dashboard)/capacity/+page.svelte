<script lang="ts">
	import type { CapacityOverviewView, NodeCapacityView, SchedulingView } from '@yoal/contracts';
	import GaugeIcon from '@lucide/svelte/icons/gauge';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import InfraTabs from '../_lib/InfraTabs.svelte';
	import PageHeader from '../_lib/PageHeader.svelte';
	import { formatBytes, formatRelative } from '../_lib/format.js';
	import { barTone, cores, diskUsedBytes, megabytes, percent } from './capacity.js';
	import Placement from './Placement.svelte';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const overview = $derived(data.overview as CapacityOverviewView | null);
	const scheduling = $derived(data.scheduling as SchedulingView | null);
	const nodeNames = $derived(
		new Map((overview?.nodes ?? []).map((node) => [node.nodeId, node.name]))
	);

	/** One resource row per node: memory, disk and CPU, each used of total and what is free. */
	function rows(node: NodeCapacityView) {
		const diskUsed = diskUsedBytes(node);
		return [
			{
				label: 'Memory',
				value: percent(node.reservedMemoryMb, node.sliceMemoryMb),
				detail: `${megabytes(node.reservedMemoryMb)} reserved of ${megabytes(node.sliceMemoryMb)}`,
				free: `${megabytes(Math.max(0, node.freeMemoryMb))} free`
			},
			{
				label: 'Disk',
				value: percent(diskUsed, node.diskTotalBytes),
				detail:
					diskUsed === null
						? 'not reported yet'
						: `${formatBytes(diskUsed)} used of ${formatBytes(node.diskTotalBytes)}${node.reservedDiskBytes > 0 ? ` · ${formatBytes(node.reservedDiskBytes)} held by volumes` : ''}`,
				free: node.diskFreeBytes === null ? '' : `${formatBytes(node.diskFreeBytes)} free`
			},
			{
				label: 'CPU',
				value: percent(node.reservedCpuMillis ?? null, node.cpuBudgetMillis ?? null),
				detail: node.cpuBudgetMillis
					? `${cores(node.reservedCpuMillis ?? 0)} reserved of ${cores(node.cpuBudgetMillis)}`
					: `${cores(node.reservedCpuMillis ?? 0)} reserved · cores not reported`,
				free: node.cpuBudgetMillis
					? `${cores(Math.max(0, node.cpuBudgetMillis - (node.reservedCpuMillis ?? 0)))} free`
					: ''
			}
		];
	}
</script>

<svelte:head>
	<title>Capacity · Servers · Yoal</title>
</svelte:head>

<PageHeader
	eyebrow="System"
	title="Capacity"
	description="What each server has reserved and free, what could move to even it out, and why recent placements were refused."
	bordered={false}
/>

{#if !data.denied}
	<div class="mb-6"><InfraTabs /></div>
{/if}

{#snippet bar(value: number | null)}
	<div class="h-2 w-full rounded-full bg-muted">
		<div class="h-full rounded-full {barTone(value)}" style="width: {value ?? 0}%"></div>
	</div>
{/snippet}

{#if data.denied}
	<EmptyState
		icon={ServerIcon}
		title="Platform admin required"
		description="Capacity names every node and what runs on it."
	/>
{:else if overview}
	{@const fleet = overview.fleet}
	<div class="flex flex-col gap-6">
		<section class="grid gap-3 sm:grid-cols-3" aria-label="Totals across all servers">
			{#each [{ label: 'Memory', value: percent(fleet.reservedMemoryMb, fleet.memoryMb), used: `${megabytes(fleet.reservedMemoryMb)} of ${megabytes(fleet.memoryMb)} reserved`, free: `${megabytes(fleet.freeMemoryMb)} free` }, { label: 'Disk', value: percent(fleet.diskTotalBytes - fleet.diskFreeBytes, fleet.diskTotalBytes), used: `${formatBytes(Math.max(0, fleet.diskTotalBytes - fleet.diskFreeBytes))} of ${formatBytes(fleet.diskTotalBytes)} used`, free: `${formatBytes(fleet.diskFreeBytes)} free` }, { label: 'CPU', value: percent(fleet.reservedCpuMillis, fleet.cpuBudgetMillis), used: `${cores(fleet.reservedCpuMillis)} of ${fleet.cpuBudgetMillis ? cores(fleet.cpuBudgetMillis) : 'unknown'} reserved`, free: fleet.cpuBudgetMillis ? `${cores(Math.max(0, fleet.cpuBudgetMillis - fleet.reservedCpuMillis))} free` : '' }] as total (total.label)}
				<Card.Root class="gap-2 py-4">
					<Card.Content class="flex flex-col gap-2 px-4">
						<div class="flex items-baseline justify-between gap-2">
							<span class="text-sm font-medium">Total {total.label === 'CPU' ? 'CPU' : total.label.toLowerCase()}</span>
							<span class="text-lg font-semibold tabular-nums">{total.value === null ? '—' : `${total.value}%`}</span>
						</div>
						{@render bar(total.value)}
						<div class="flex justify-between gap-2 text-xs text-muted-foreground">
							<span>{total.used}</span><span>{total.free}</span>
						</div>
					</Card.Content>
				</Card.Root>
			{/each}
		</section>

		<Card.Root>
			<Card.Header>
				<Card.Title>Servers</Card.Title>
				<Card.Description>
					Memory and CPU are what is placed there has reserved against the node's workload budget; disk is what the node
					last reported.
				</Card.Description>
			</Card.Header>
			<Card.Content class="flex flex-col divide-y">
				{#each overview.nodes as node (node.nodeId)}
					{@const holders = overview.consumersByNode[node.nodeId] ?? []}
					<div class="grid gap-4 py-4 first:pt-0 last:pb-0 lg:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
						<div class="flex flex-col gap-3">
							<div class="flex flex-wrap items-center gap-2">
								<span class="font-medium">{node.name}</span>
								<Badge variant="outline">{node.mode}</Badge>
								<Badge variant={node.status === 'online' ? 'success' : 'warning'}>{node.status}</Badge>
								<span class="text-xs text-muted-foreground">
									{node.workloadCount} placed
								</span>
							</div>
							{#each rows(node) as row (row.label)}
								<div class="grid grid-cols-[4rem_1fr] items-center gap-x-3 gap-y-0.5">
									<span class="text-xs text-muted-foreground">{row.label}</span>
									{@render bar(row.value)}
									<span></span>
									<div class="flex justify-between gap-2 text-xs text-muted-foreground tabular-nums">
										<span>{row.detail}</span><span>{row.free}</span>
									</div>
								</div>
							{/each}
						</div>
						<div class="flex flex-col gap-1">
							<span class="text-xs font-medium text-muted-foreground">Largest holders</span>
							{#if holders.length === 0}
								<span class="text-xs text-muted-foreground">Nothing reserves memory here.</span>
							{:else}
								<ul class="flex flex-col gap-0.5 text-sm">
									{#each holders as holder, index (`${holder.kind}:${holder.name}:${index}`)}
										<li class="flex items-baseline justify-between gap-2">
											<span class="min-w-0 truncate">
												{holder.name}
												<span class="text-xs text-muted-foreground">{holder.kind}</span>
											</span>
											<span class="shrink-0 text-xs tabular-nums">{megabytes(holder.memoryMb)}</span>
										</li>
									{/each}
								</ul>
							{/if}
						</div>
					</div>
				{:else}
					<p class="text-sm text-muted-foreground">No nodes yet.</p>
				{/each}
			</Card.Content>
		</Card.Root>

		{#if scheduling}
			<Placement {scheduling} />
		{/if}

		<div class="grid gap-6 lg:grid-cols-2">
			<Card.Root>
				<Card.Header>
					<Card.Title>Largest consumers</Card.Title>
					<Card.Description>The biggest memory reservations across every node.</Card.Description>
				</Card.Header>
				<Card.Content>
					{#if overview.consumers.length === 0}
						<p class="text-sm text-muted-foreground">Nothing reserves memory yet.</p>
					{:else}
						<table class="w-full text-sm">
							<thead class="text-left text-xs text-muted-foreground">
								<tr><th class="pb-1 font-medium">Name</th><th class="pb-1 font-medium">Node</th><th class="pb-1 text-right font-medium">Memory</th><th class="pb-1 text-right font-medium">CPU</th></tr>
							</thead>
							<tbody>
								{#each overview.consumers as consumer, index (`${consumer.nodeId}:${consumer.kind}:${consumer.name}:${index}`)}
									<tr class="border-t">
										<td class="py-1.5">{consumer.name} <span class="text-xs text-muted-foreground">{consumer.kind}</span></td>
										<td class="py-1.5 text-muted-foreground">{nodeNames.get(consumer.nodeId) ?? consumer.nodeId}</td>
										<td class="py-1.5 text-right tabular-nums">{megabytes(consumer.memoryMb)}</td>
										<td class="py-1.5 text-right text-muted-foreground tabular-nums">{consumer.cpuMillis === null ? '—' : cores(consumer.cpuMillis)}</td>
									</tr>
								{/each}
							</tbody>
						</table>
					{/if}
				</Card.Content>
			</Card.Root>

			<Card.Root>
				<Card.Header>
					<Card.Title>Recent placement refusals</Card.Title>
					<Card.Description>
						Apps and clusters this control plane could not place, and each node's reason. Kept in memory: the list starts
						empty after a restart.
					</Card.Description>
				</Card.Header>
				<Card.Content>
					{#if overview.refusals.length === 0}
						<EmptyState icon={GaugeIcon} title="No refusals" description="Every recent placement found a node." />
					{:else}
						<ul class="flex flex-col divide-y">
							{#each overview.refusals as refusal, index (`${refusal.at}:${index}`)}
								<li class="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
									<div class="flex flex-wrap items-baseline gap-2 text-sm">
										<span class="font-medium">{refusal.name}</span>
										<span class="text-xs text-muted-foreground">{refusal.kind}{refusal.memoryMb ? ` · ${megabytes(refusal.memoryMb)}` : ''}</span>
										<span class="ml-auto text-xs text-muted-foreground">{formatRelative(refusal.at)}</span>
									</div>
									<p class="text-xs text-muted-foreground">{refusal.message}</p>
									{#if refusal.rejections.length > 0}
										<ul class="flex flex-col gap-0.5 text-xs">
											{#each refusal.rejections as rejection (rejection.nodeId)}
												<li><span class="font-mono">{rejection.name}</span> <span class="text-muted-foreground">{rejection.reason}</span></li>
											{/each}
										</ul>
									{/if}
								</li>
							{/each}
						</ul>
					{/if}
				</Card.Content>
			</Card.Root>
		</div>
	</div>
{/if}
