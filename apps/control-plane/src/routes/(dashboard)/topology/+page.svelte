<script lang="ts">
	import { resolve } from '$app/paths';
	import type { BlastRadiusView, HaRolesView, TopologyNodeView, TopologyView } from '@yoal/contracts';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import HaRolesCard from '../_lib/HaRolesCard.svelte';
	import InfraTabs from '../_lib/InfraTabs.svelte';
	import { nodeRoleCopy } from '../_lib/node-roles.js';
	import PageHeader from '../_lib/PageHeader.svelte';
	import { formatBytes } from '../_lib/format.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	const view = $derived(data.view as TopologyView | null);
	const blast = $derived(data.blast as Record<string, BlastRadiusView>);
	const roles = $derived((data.roles ?? null) as HaRolesView | null);
	const haRolesByNode = $derived(new Map((roles?.nodes ?? []).map((node) => [node.nodeId, node])));

	function hardwareSummary(node: TopologyNodeView): string {
		const hw = node.hardware;
		if (!hw) return 'not reported';
		const parts: string[] = [];
		if (hw.cores) parts.push(`${hw.cores} cores`);
		if (hw.memoryBytes) parts.push(`${Math.round(hw.memoryBytes / 1024 ** 3)} GB RAM`);
		if (hw.gpus?.length) parts.push(`${hw.gpus.length} GPU${hw.gpus.length === 1 ? '' : 's'}`);
		if (hw.virtualization && hw.virtualization !== 'none') parts.push(hw.virtualization);
		return parts.join(' · ') || 'reported';
	}

	function diskSummary(node: TopologyNodeView): string {
		if (node.disks.length === 0) return 'system disk only';
		return node.disks.map((disk) => `${disk.name} (${disk.tier}${disk.remote ? ', network' : ''}${disk.freeBytes !== null ? `, ${formatBytes(disk.freeBytes)} free` : ''})`).join(', ');
	}
</script>

<svelte:head>
	<title>Outage impact · Servers · Yoal</title>
</svelte:head>

<PageHeader
	eyebrow="System"
	title="Outage impact"
	description="What losing each server would take down, which ones fail together, and what each may run."
	bordered={false}
/>

{#if !data.denied}
	<div class="mb-6"><InfraTabs /></div>
{/if}

{#if data.denied}
	<EmptyState
		icon={ServerIcon}
		title="Platform admin required"
		description="Topology is a platform-level view: it names every node, zone and workload in the fleet."
	/>
{:else if view}
	<div class="flex flex-col gap-6">
		<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
			{#each view.zones as zone (zone.zone)}
				<Card.Root>
					<Card.Header>
						<Card.Title class="flex items-center gap-2 text-base">
							<span class="font-mono">{zone.zone}</span>
							<Badge variant="secondary">{zone.nodes.length} node{zone.nodes.length === 1 ? '' : 's'}</Badge>
						</Card.Title>
						<Card.Description>What losing this zone takes down, before anything fails over.</Card.Description>
					</Card.Header>
					<Card.Content class="text-sm">
						<dl class="grid grid-cols-3 gap-2 text-center">
							<div class="rounded-lg border p-2">
								<dt class="text-xs text-muted-foreground">Workloads</dt>
								<dd class="text-lg font-semibold">{zone.workloads}</dd>
							</div>
							<div class="rounded-lg border p-2">
								<dt class="text-xs text-muted-foreground">Databases</dt>
								<dd class="text-lg font-semibold">{zone.databases}</dd>
							</div>
							<div class="rounded-lg border p-2">
								<dt class="text-xs text-muted-foreground">Storage</dt>
								<dd class="text-lg font-semibold">{zone.storageInstances}</dd>
							</div>
						</dl>
					</Card.Content>
				</Card.Root>
			{/each}
		</div>

		<Card.Root>
			<Card.Header>
				<Card.Title>Servers</Card.Title>
				<Card.Description>
					What each machine may run, and what is on it now: the last column is what an outage of
					that machine alone would take down.
				</Card.Description>
			</Card.Header>
			<Card.Content class="overflow-x-auto">
				<table class="w-full text-sm">
					<thead class="text-left text-xs uppercase tracking-wide text-muted-foreground">
						<tr class="border-b">
							<th class="px-2 py-2">Node</th>
							<th class="px-2 py-2">Zone</th>
							<th class="px-2 py-2">Roles</th>
							<th class="px-2 py-2">Hardware</th>
							<th class="px-2 py-2">Disks</th>
							<th class="px-2 py-2">If it is lost</th>
						</tr>
					</thead>
					<tbody>
						{#each view.nodes as node (node.id)}
							<tr class="border-b last:border-0 align-top">
								<td class="px-2 py-3">
									<a class="font-medium hover:underline" href={resolve('/(dashboard)/nodes')}>{node.name}</a>
									<div class="text-xs text-muted-foreground">
										{node.status} · {node.mode}{node.publicAddress ? ` · ${node.publicAddress}` : ''}
									</div>
								</td>
								<td class="px-2 py-3 font-mono text-xs">{node.zone}</td>
								<td class="px-2 py-3">
									<div class="flex flex-wrap gap-1">
										{#each node.roles as role (role)}
											<Badge variant="outline" class="text-[11px] font-normal" title={nodeRoleCopy[role].does}>
												{nodeRoleCopy[role].label}
											</Badge>
										{/each}
										{#if haRolesByNode.get(node.id)?.control}
											<Badge variant="info" class="text-[11px] font-normal"
												>control {haRolesByNode.get(node.id)?.control}</Badge
											>
										{/if}
										{#if haRolesByNode.get(node.id)?.changed}
											<Badge
												variant="warning"
												class="text-[11px] font-normal"
												title="Took or gave up an HA role in the last failover">changed</Badge
											>
										{/if}
									</div>
								</td>
								<td class="px-2 py-3">
									<div>{hardwareSummary(node)}</div>
									{#if Object.keys(node.labels).length > 0}
										<div class="text-xs text-muted-foreground">
											{Object.entries(node.labels).map(([key, value]) => `${key}=${value}`).join(' · ')}
										</div>
									{/if}
								</td>
								<td class="px-2 py-3 text-xs">{diskSummary(node)}</td>
								<td class="px-2 py-3">
									{#if blast[node.id]}
										<div class="flex flex-wrap gap-1 text-xs">
											<Badge variant="secondary">{blast[node.id]!.summary.workloads} app</Badge>
											<Badge variant="secondary">{blast[node.id]!.summary.databases} db</Badge>
											<Badge variant="secondary">{blast[node.id]!.summary.storageInstances} storage</Badge>
											<Badge variant="secondary">{blast[node.id]!.summary.disks} disk</Badge>
										</div>
									{:else}
										<span class="text-xs text-muted-foreground">—</span>
									{/if}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</Card.Content>
		</Card.Root>

		{#if data.features.ha}
			<HaRolesCard {roles} />
		{/if}

		<p class="text-xs text-muted-foreground">
			This page only reads. Change a machine's zone, roles and labels under
			<a class="underline underline-offset-4" href={resolve('/(dashboard)/nodes')}>Machines</a> → Edit{#if data.features.ha}; spread
				copies across zones with
				<a class="underline underline-offset-4" href={resolve('/(dashboard)/settings/high-availability')}
					>High availability</a
				>{/if}.
		</p>
	</div>
{/if}
