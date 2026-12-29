<script lang="ts">
	import DetailList from '#lib/components/yoal/DetailList.svelte';
	import { resolve } from '$app/paths';
	import type { NodeView } from '@yoal/core';
	import { NODE_STORAGE_DEFAULTS, compareSemver, parseSemver } from '@yoal/contracts';
	import { logExplorerHref, nodeLogLink } from '@yoal/contracts';
	import { goto, invalidateAll } from '$app/navigation';
	import { page } from '$app/state';
	import CircleArrowUpIcon from '@lucide/svelte/icons/circle-arrow-up';
	import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import CirclePauseIcon from '@lucide/svelte/icons/circle-pause';
	import CirclePlayIcon from '@lucide/svelte/icons/circle-play';
	import CopyIcon from '@lucide/svelte/icons/copy';
	import HammerIcon from '@lucide/svelte/icons/hammer';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import WaypointsIcon from '@lucide/svelte/icons/waypoints';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import ScrollTextIcon from '@lucide/svelte/icons/scroll-text';
	import ServerIcon from '@lucide/svelte/icons/server';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import SignpostIcon from '@lucide/svelte/icons/signpost';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import WrenchIcon from '@lucide/svelte/icons/wrench';
	import { formatTaint } from '@yoal/contracts';
	import { toast } from '#lib/inbox/toast.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import SecretDialog from '#lib/components/yoal/SecretDialog.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import StatusDot from '#lib/components/yoal/StatusDot.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import EmptyState from '../_lib/EmptyState.svelte';
	import InfraTabs from '../_lib/InfraTabs.svelte';
	import NodeStats from '../_lib/NodeStats.svelte';
	import PageHeader from '../_lib/PageHeader.svelte';
	import RowMenu from '../_lib/RowMenu.svelte';
	import { formatBytes, formatDateTime, formatRelative } from '../_lib/format.js';
	import { NODE_ROLE_ORDER, nodeRoleCopy } from '../_lib/node-roles.js';
	import AddNodeDialog from './_components/AddNodeDialog.svelte';
	import DrainPanel from './_components/DrainPanel.svelte';
	import EdgeBadges from './_components/EdgeBadges.svelte';
	import EditNodeDialog from './_components/EditNodeDialog.svelte';
	import MaintenanceDialog from './_components/MaintenanceDialog.svelte';
	import RecentRollouts from './_components/RecentRollouts.svelte';
	import RolloutPanel from './_components/RolloutPanel.svelte';
	import UpdateFleetDialog from './_components/UpdateFleetDialog.svelte';
	import type { PageProps } from './$types';

	interface NodesFormResult {
		command?: string;
		expiresAt?: string;
		rotatedToken?: string;
		nodeId?: string;
	}

	let { data, form }: PageProps = $props();
	const result = $derived(form as NodesFormResult | null);

	/** `?new=1` (the Overview's Get started list) opens Add a server straight away. */
	let addOpen = $state(page.url.searchParams.get('new') === '1');
	let commandOpen = $state(false);
	let tokenOpen = $state(false);

	let editOpen = $state(false);
	let editingId = $state<string | null>(null);
	// Read from the live list, so the dialog shows what the last save left.
	const editing = $derived(
		data.denied ? undefined : data.nodes.find((node) => node.id === editingId)
	);

	function edit(node: NodeView) {
		editingId = node.id;
		editOpen = true;
	}

	// Maintenance mode (D452): its own dialog, read from the live list like Edit.
	let maintenanceOpen = $state(false);
	let maintenanceId = $state<string | null>(null);
	const maintaining = $derived(
		data.denied ? undefined : data.nodes.find((node) => node.id === maintenanceId)
	);
	function startMaintenance(node: NodeView) {
		maintenanceId = node.id;
		maintenanceOpen = true;
	}
	function endMaintenance(node: NodeView) {
		askConfirm({
			title: `End maintenance on ${node.name}?`,
			description: 'It takes new placements again, its alerts resume and fleet updates include it.',
			confirmLabel: 'End maintenance',
			action: '?/setMaintenance',
			fields: { nodeId: node.id, maintenance: 'false' }
		});
	}

	/** Requested vs applied storage, for the node card. */
	function storageState(node: NodeView): { tone: 'pending' | 'failed'; text: string } | null {
		const { dataDir, buildDir, status } = node.storage;
		if (!status) {
			if (!dataDir && !buildDir) return null;
			return { tone: 'pending', text: 'Storage move requested; waiting for the node to report.' };
		}
		const current = status.requested.dataDir === dataDir && status.requested.buildDir === buildDir;
		if (current && status.status === 'failed')
			return {
				tone: 'failed',
				text: `Storage move failed: ${status.message ?? 'see journalctl -u yoal-storage'}`
			};
		if (!current || status.status === 'pending')
			return { tone: 'pending', text: status.message ?? 'Storage move in progress.' };
		return null;
	}

	$effect(() => {
		if (result?.command) commandOpen = true;
	});
	$effect(() => {
		if (result?.rotatedToken) tokenOpen = true;
	});

	const online = $derived(data.denied ? 0 : data.nodes.filter((n) => n.status === 'online').length);
	const rotatedNode = $derived(
		data.denied ? undefined : data.nodes.find((node) => node.id === result?.nodeId)
	);
	const capacityByNode = $derived(new Map(data.capacity.map((item) => [item.nodeId, item])));
	/** Zones only matter once there is more than one machine or one has been named. */
	const showZones = $derived(
		!data.denied && (data.nodes.length > 1 || data.nodes.some((node) => node.zone !== 'default'))
	);
	const haLabel: Record<string, string> = { ha: 'HA', 'ha-dr': 'HA with disaster recovery' };

	function rotate(node: { id: string; name: string }) {
		askConfirm({
			title: `Rotate the token for ${node.name}?`,
			description:
				'The current agent token stops working immediately. You will need to update the node and restart the agent.',
			confirmLabel: 'Rotate token',
			tone: 'danger',
			action: '?/rotateToken',
			fields: { nodeId: node.id }
		});
	}

	function makeEdge(node: { id: string; name: string }) {
		const current = data.denied ? undefined : data.nodes.find((item) => item.mode === 'edge');
		askConfirm({
			title: `Make ${node.name} the edge node?`,
			description: `${node.name} takes over ingress and serves every static site${current ? `; ${current.name} becomes a worker and keeps the apps and databases already on it` : ''}. Yoal changes the roles only: if ${node.name} is a different machine, point DNS for the platform and content domains at it and give its agent the TLS settings an edge needs (docs/OPS.md).`,
			confirmLabel: 'Make edge',
			tone: 'danger',
			typeToConfirm: node.name,
			action: '?/setEdge',
			fields: { nodeId: node.id }
		});
	}

	function removeNode(node: { id: string; name: string }) {
		askConfirm({
			title: `Remove ${node.name} from Yoal?`,
			description:
				'Its token is revoked at once, its disks are dropped and any builds it claimed go back to the queue. Projects, workloads, databases, storage instances or app volumes still on it block the removal. Nothing on the machine is deleted; uninstall the agent there afterwards.',
			confirmLabel: 'Remove node',
			tone: 'danger',
			typeToConfirm: node.name,
			action: '?/removeNode',
			fields: { nodeId: node.id }
		});
	}

	/** A node update counts as stuck after this long without the new version (core NODE_UPDATE_STALE_MS). */
	const UPDATE_STALE_MS = 15 * 60 * 1000;

	type UpdateState =
		| { kind: 'current' }
		| { kind: 'available'; target: string; selfUpdate: boolean }
		| { kind: 'pending'; target: string; stale: boolean }
		| { kind: 'failed'; target: string; error: string };

	/** Where a node stands against the control plane's release (D99). */
	function updateState(node: NodeView): UpdateState {
		if (node.update?.status === 'pending') {
			const since = node.update.requestedAt ? Date.parse(node.update.requestedAt) : Date.now();
			return {
				kind: 'pending',
				target: node.update.version,
				stale: Date.now() - since > UPDATE_STALE_MS
			};
		}
		const target = data.denied ? null : parseSemver(data.targetVersion);
		const running = parseSemver(node.agentVersion);
		if (!target || (running && compareSemver(running, target) >= 0)) return { kind: 'current' };
		if (node.update?.status === 'failed')
			return {
				kind: 'failed',
				target: target.version,
				error: node.update.error ?? 'The node reported no reason.'
			};
		return {
			kind: 'available',
			target: target.version,
			selfUpdate: node.capabilities.includes('node-update')
		};
	}

	function updateAgent(node: NodeView, target: string) {
		askConfirm({
			title: `Update ${node.name} to ${target}?`,
			description: `The node downloads the signed ${target} release from GitHub, checks its signature and checksum, replaces yoal-agent and yoal-helper, and restarts them. Sites and workloads keep running; the node shows offline for a few seconds while its agent restarts.`,
			confirmLabel: 'Update node',
			action: '?/updateAgent',
			fields: { nodeId: node.id }
		});
	}

	// Fleet updates in waves (CLUSTERING §3.11): one rollout at a time, against the same target.
	let fleetOpen = $state(false);
	const behind = $derived(
		data.denied ? 0 : data.nodes.filter((node) => updateState(node).kind !== 'current').length
	);
	const fleetBlocked = $derived(
		!data.targetVersion
			? 'The control plane is not on a release version, so there is nothing to install.'
			: data.activeRollout
				? 'A fleet update is already running. Finish or cancel it first.'
				: behind === 0
					? `Every node already runs ${data.targetVersion}.`
					: ''
	);
	const recentRollouts = $derived(
		data.recentRollouts.filter((rollout) => rollout.id !== data.activeRollout?.id)
	);

	// Node updates, fleet rollouts and drains are activities (D315): refresh when one changes
	// instead of polling, so the list follows the agent restart and the drain's moves (D271).
	$effect(() => {
		if (data.denied) return;
		return inbox.refreshOn(
			(activity) =>
				activity.source === 'node-update' ||
				activity.source === 'node-drain' ||
				activity.source === 'node-join' ||
				activity.kind === 'node.rollout',
			() => invalidateAll()
		);
	});

	function setBuilder(node: { id: string; name: string; canBuild: boolean }) {
		askConfirm({
			title: node.canBuild
				? `Remove the Builder role from ${node.name}?`
				: `Make ${node.name} a Builder?`,
			description: node.canBuild
				? 'Queued git builds wait for another Builder node. Existing deployments are unaffected.'
				: 'This node will claim git builds one at a time. Builds run in a transient sandboxed unit with a 10-minute cap, so they need yoal-builder.service on the node.',
			confirmLabel: node.canBuild ? 'Remove Builder role' : 'Make Builder',
			tone: node.canBuild ? 'danger' : 'default',
			action: '?/setBuilder',
			fields: { nodeId: node.id, builder: node.canBuild ? 'false' : 'true' }
		});
	}

	async function copy(text: string) {
		await navigator.clipboard.writeText(text);
		toast.success('Copied to the clipboard.');
	}
</script>

<svelte:head>
	<title>Servers · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.nodes"
		eyebrow="System"
		title="Servers"
		description="The servers that run your sites, apps and databases, called nodes in commands and docs. Each one checks in for its work, so it needs no inbound ports."
		bordered={false}
	>
		{#if !data.denied}
			{#if data.canUpdateFleet && data.nodes.length > 0 && (behind > 0 || data.activeRollout)}
				<span title={fleetBlocked || undefined}>
					<Button
						variant="outline"
						disabled={fleetBlocked !== ''}
						onclick={() => (fleetOpen = true)}
					>
						<CircleArrowUpIcon />
						Update fleet{behind > 0 ? ` (${behind})` : ''}
					</Button>
				</span>
			{/if}
			<Button onclick={() => (addOpen = true)}>
				<PlusIcon />
				Add a server
			</Button>
		{/if}
	</PageHeader>

	{#if !data.denied}
		<InfraTabs />
	{/if}

	{#if data.denied}
		<EmptyState
			icon={ShieldAlertIcon}
			title="Platform admin required"
			description="Nodes, Caddy and global settings are platform-level resources. Your role can use projects and deployments, but cannot inspect or enrol machines."
		>
			<Button href={resolve('/(dashboard)/overview')} variant="outline" size="sm"
				>Back to overview</Button
			>
			<Button href={`${resolve('/(dashboard)/settings')}#access`} variant="ghost" size="sm"
				>View your role</Button
			>
		</EmptyState>
	{:else if data.nodes.length === 0}
		<EmptyState
			icon={ServerIcon}
			title="No machines yet"
			description="Create a one-time join command, run it on the machine, and it appears here after its first check-in."
		>
			<Button size="sm" onclick={() => (addOpen = true)}><PlusIcon />Add a server</Button>
		</EmptyState>
	{:else}
		{#if data.activeRollout}
			<RolloutPanel rollout={data.activeRollout} canUpdate={data.canUpdateFleet} />
		{/if}

		{#if data.can.manageHa}
			<!-- The one thing most installs with a second machine want next. -->
			<div
				class="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-muted/30 px-4 py-3"
			>
				<div class="flex min-w-0 items-start gap-3">
					<WaypointsIcon class="mt-0.5 size-4 shrink-0 text-muted-foreground" />
					<div class="min-w-0">
						<p class="flex flex-wrap items-center gap-2 text-sm font-medium">
							High availability
							<Badge variant={data.haProfile === 'single' ? 'neutral' : 'success'}>
								{data.haProfile === 'single'
									? 'Off'
									: `On · ${haLabel[data.haProfile] ?? data.haProfile}`}
							</Badge>
						</p>
						<p class="text-xs text-muted-foreground">
							{#if data.haProfile !== 'single'}
								The install keeps serving when a machine is lost. Status, drills and history are one
								click away.
							{:else if data.nodes.length < 2}
								With a second machine in another zone, Yoal can keep serving when one is lost. Add
								one to start.
							{:else}
								You have {data.nodes.length} machines. Five guided steps make the install keep serving
								when one is lost.
							{/if}
						</p>
					</div>
				</div>
				<Button
					href={resolve('/(dashboard)/settings/high-availability')}
					variant={data.haProfile === 'single' && data.nodes.length > 1 ? 'default' : 'outline'}
					size="sm"
				>
					{data.haProfile === 'single' ? 'Set up' : 'Open'}
				</Button>
			</div>
		{/if}

		<p class="text-sm text-muted-foreground">
			<span class="font-mono text-foreground tabular-nums">{online}/{data.nodes.length}</span>
			online
		</p>
		<div class="grid gap-4 lg:grid-cols-2">
			{#each data.nodes as node (node.id)}
				{@const capacity = capacityByNode.get(node.id)}
				{@const update = updateState(node)}
				{@const storage = storageState(node)}
				{@const nodeDisks = data.disksByNode[node.id] ?? []}
				<Card.Root class="gap-4">
					<Card.Header>
						<div class="flex items-start gap-3">
							<span
								class="relative flex size-10 shrink-0 items-center justify-center rounded-md bg-muted"
							>
								<ServerIcon class="size-[18px] text-muted-foreground" />
								<StatusDot status={node.status} class="absolute -top-0.5 -right-0.5" />
							</span>
							<div class="min-w-0 space-y-1.5">
								<Card.Title class="flex flex-wrap items-center gap-2">
									{node.name}
									<StatusBadge status={node.status} />
									{#if node.maintenance}
										<Badge
											variant="warning"
											class="gap-1"
											title="{node.maintenance.reason}{node.maintenance.until
												? ` · until ${formatDateTime(node.maintenance.until)}`
												: ''}"
										>
											<WrenchIcon class="size-3" />Maintenance
										</Badge>
									{/if}
									{#if node.mode === 'edge'}
										<Badge
											variant="secondary"
											title="Runs the control plane and is the first machine to serve traffic"
											>Edge</Badge
										>
									{/if}
								</Card.Title>
								<div class="flex flex-wrap items-center gap-1" aria-label="What {node.name} runs">
									{#each NODE_ROLE_ORDER.filter((role) => node.roles.includes(role)) as role (role)}
										<Badge
											variant="outline"
											class="text-[11px] font-normal"
											title={nodeRoleCopy[role].does}
										>
											{nodeRoleCopy[role].label}
										</Badge>
									{/each}
									{#if node.canBuild}
										<Badge variant="brand" class="gap-1 text-[11px]">
											<HammerIcon class="size-3" />Builder
										</Badge>
									{/if}
									{#if showZones}
										<Badge
											variant="outline"
											class="font-mono text-[11px] font-normal"
											title="Zone: machines that fail together"
										>
											{node.zone}{node.region && node.region !== 'default'
												? ` · ${node.region}`
												: ''}
										</Badge>
									{/if}
								</div>
								<EdgeBadges edge={node.edge} edgeAt={node.edgeAt} />
							</div>
						</div>
						<Card.Action>
							<RowMenu label="Actions for {node.name}">
								<DropdownMenu.Item onSelect={() => edit(node)}>
									<PencilIcon />Edit node
								</DropdownMenu.Item>
								<DropdownMenu.Item
									onSelect={() =>
										runAction('?/setDraining', {
											nodeId: node.id,
											draining: node.status === 'draining' ? 'false' : 'true'
										})}
								>
									{#if node.status === 'draining'}
										<CirclePlayIcon />Resume placements
									{:else}
										<CirclePauseIcon />Drain node (move work off)
									{/if}
								</DropdownMenu.Item>
								{#if node.maintenance}
									<DropdownMenu.Item onSelect={() => startMaintenance(node)}>
										<WrenchIcon />Change maintenance
									</DropdownMenu.Item>
									<DropdownMenu.Item onSelect={() => endMaintenance(node)}>
										<CirclePlayIcon />End maintenance
									</DropdownMenu.Item>
								{:else}
									<DropdownMenu.Item onSelect={() => startMaintenance(node)}>
										<WrenchIcon />Maintenance (keep work here)
									</DropdownMenu.Item>
								{/if}
								{#if (update.kind === 'available' && update.selfUpdate) || update.kind === 'failed'}
									<DropdownMenu.Item onSelect={() => updateAgent(node, update.target)}>
										<CircleArrowUpIcon />{update.kind === 'failed' ? 'Retry update' : 'Update node'}
									</DropdownMenu.Item>
								{/if}
								{#if data.canReadPlatformLogs}
									<!-- The node's own services (agent, helper, Caddy…) in the Logs Explorer (§9.3). -->
									<DropdownMenu.Item
										onSelect={() =>
											// eslint-disable-next-line svelte/no-navigation-without-resolve -- /logs plus its query string
											goto(logExplorerHref(nodeLogLink({ nodeId: node.id })))}
									>
										<ScrollTextIcon />Platform logs
									</DropdownMenu.Item>
								{/if}
								<DropdownMenu.Separator />
								<DropdownMenu.Item onSelect={() => setBuilder(node)}>
									<HammerIcon />
									{node.canBuild ? 'Remove Builder role' : 'Make this a Builder'}
								</DropdownMenu.Item>
								{#if node.mode !== 'edge' && node.status === 'online'}
									<DropdownMenu.Item onSelect={() => makeEdge(node)}>
										<SignpostIcon />Make this the edge
									</DropdownMenu.Item>
								{/if}
								<DropdownMenu.Item onSelect={() => copy(node.id)}>
									<CopyIcon />Copy node ID
								</DropdownMenu.Item>
								<DropdownMenu.Separator />
								<DropdownMenu.Item variant="destructive" onSelect={() => rotate(node)}>
									<RefreshCwIcon />Rotate token
								</DropdownMenu.Item>
								{#if node.mode !== 'edge'}
									<DropdownMenu.Item variant="destructive" onSelect={() => removeNode(node)}>
										<Trash2Icon />Remove node
									</DropdownMenu.Item>
								{/if}
							</RowMenu>
						</Card.Action>
					</Card.Header>

					<Card.Content class="space-y-4">
						{#if node.maintenance}
							<div class="rounded-md border border-warning/40 bg-warning/5 px-2.5 py-2 text-xs">
								<p class="flex items-center gap-1.5 font-medium">
									<WrenchIcon class="size-3.5 shrink-0 text-warning" />In maintenance: {node.maintenance.reason}
								</p>
								<p class="mt-0.5 text-muted-foreground">
									Since <time datetime={node.maintenance.since}>{formatRelative(node.maintenance.since)}</time>{#if node.maintenance.until}, ends <time datetime={node.maintenance.until}>{formatDateTime(node.maintenance.until)}</time>{:else}, until someone ends it{/if}.
									No new placements, alerts are quiet and fleet updates skip it. What runs here keeps
									running here{node.status === 'draining' ? '; the drain is still moving it off' : ''}.
								</p>
							</div>
						{/if}
						{#if data.drainReports[node.id]}
							<DrainPanel report={data.drainReports[node.id]!} />
						{/if}
						{#if node.taints.length > 0}
							<div class="flex flex-wrap items-center gap-1" aria-label="Taints on {node.name}">
								<span class="text-xs text-muted-foreground">Taints</span>
								{#each node.taints as taint (formatTaint(taint))}
									<Badge
										variant="outline"
										class="font-mono text-[11px] font-normal"
										title={taint.effect === 'NoSchedule'
											? 'Only workloads that tolerate this taint are placed here'
											: 'Used only when no untainted node fits'}>{formatTaint(taint)}</Badge
									>
								{/each}
							</div>
						{/if}
						{#if update.kind === 'pending'}
							<p class="flex items-start gap-1.5 text-xs text-muted-foreground">
								{#if update.stale}
									<TriangleAlertIcon class="mt-px size-3.5 shrink-0 text-warning" />
									No answer from the machine about {update.target} yet. Check
									<code class="font-mono">journalctl -u yoal-agent -u yoal-helper</code> on it.
								{:else}
									<LoaderCircleIcon class="mt-px size-3.5 shrink-0 animate-spin" />
									Updating to {update.target}: downloading and verifying the signed release, then
									restarting the agent.
								{/if}
							</p>
						{:else if update.kind === 'failed'}
							<p class="flex items-start gap-1.5 text-xs text-destructive">
								<TriangleAlertIcon class="mt-px size-3.5 shrink-0" />
								<span>Update to {update.target} failed: {update.error}</span>
							</p>
						{:else if update.kind === 'available'}
							<div
								class="flex flex-wrap items-center justify-between gap-2 rounded-md border px-2.5 py-2 text-xs"
							>
								<span class="flex items-center gap-1.5">
									<CircleArrowUpIcon class="size-3.5 shrink-0 text-brand" />
									{#if update.selfUpdate}
										Version {update.target} is available.
									{:else}
										This agent predates dashboard updates. Update it to {update.target} by hand once (docs/OPS.md,
										“Updating worker nodes”); later updates work from here.
									{/if}
								</span>
								{#if update.selfUpdate}
									<Button
										size="sm"
										variant="outline"
										onclick={() => updateAgent(node, update.target)}
									>
										Update node
									</Button>
								{/if}
							</div>
						{/if}
						{#if storage}
							<p
								class="flex items-start gap-1.5 text-xs {storage.tone === 'failed'
									? 'text-destructive'
									: 'text-muted-foreground'}"
							>
								<HardDriveIcon class="mt-px size-3.5 shrink-0" />{storage.text}
							</p>
						{/if}

						{#if capacity}
							{@const used = capacity.sliceMemoryMb - capacity.freeMemoryMb}
							{@const pct = capacity.sliceMemoryMb > 0 ? (used / capacity.sliceMemoryMb) * 100 : 0}
							<div class="space-y-1.5">
								<div class="flex flex-wrap items-baseline justify-between gap-2 text-xs">
									<span class="text-muted-foreground">
										Reserved by {capacity.workloadCount}
										{capacity.workloadCount === 1 ? 'workload' : 'workloads'}
									</span>
									<span class="font-mono text-xs tabular-nums"
										>{capacity.reservedMemoryMb} / {capacity.sliceMemoryMb} MB</span
									>
								</div>
								<Progress
									value={Math.min(100, Math.max(0, pct))}
									aria-label="Memory reserved by workloads on {node.name}"
									class="h-1.5"
								/>
							</div>
						{/if}
						<NodeStats stats={node.stats} />

						<details class="group border-t pt-3">
							<summary
								class="flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
							>
								<ChevronRightIcon class="size-3 transition-transform group-open:rotate-90" />
								Details
								<span class="ml-auto font-mono">
									{node.agentVersion ?? node.version ?? 'version not reported'}
									{#if node.lastHeartbeatAt}· seen {formatRelative(node.lastHeartbeatAt)}{/if}
								</span>
							</summary>
							<div class="mt-2 space-y-3">
								<DetailList>
									<dt>ID</dt>
									<dd class="truncate font-mono text-xs" title={node.id}>{node.id}</dd>
									<dt>Agent</dt>
									<dd class="flex flex-wrap items-center justify-end gap-1.5 font-mono text-xs">
										{node.agentVersion ?? node.version ?? 'not reported'}
										{#if update.kind === 'available'}
											<Badge variant="brand">{update.target} available</Badge>
										{:else if update.kind === 'pending'}
											<Badge variant="info">updating to {update.target}</Badge>
										{:else if update.kind === 'failed'}
											<Badge variant="danger">update failed</Badge>
										{/if}
									</dd>
									<dt>Address</dt>
									<dd class="font-mono text-xs">{node.publicAddress ?? 'not reported'}</dd>
									{#if node.networkMode === 'yoal'}
										<dt>Private network</dt>
										<dd class="font-mono text-xs">
											{node.privateAddress ?? 'overlay'}
											{#if node.wireguardStatus}
												· {node.wireguardStatus.peers.length} peer{node.wireguardStatus.peers
													.length === 1
													? ''
													: 's'}
											{/if}
										</dd>
									{/if}
									<dt>Data</dt>
									<dd class="truncate font-mono text-xs" title="Release cache and agent state">
										{node.storage.status?.dataDir ??
											node.storage.dataDir ??
											NODE_STORAGE_DEFAULTS.dataDir}
									</dd>
									<dt>Last check-in</dt>
									<dd class="text-sm">
										{#if node.lastHeartbeatAt}
											<time datetime={node.lastHeartbeatAt}
												>{formatDateTime(node.lastHeartbeatAt)}</time
											>
										{:else}
											<span class="text-muted-foreground">never</span>
										{/if}
									</dd>
									<dt>Added</dt>
									<dd class="text-sm">
										<time datetime={node.createdAt}>{formatDateTime(node.createdAt)}</time>
									</dd>
								</DetailList>
								<div class="space-y-2">
									<div class="flex items-center justify-between gap-2">
										<span class="text-xs font-medium">Disks</span>
										<a
											class="text-xs text-muted-foreground underline-offset-2 hover:underline"
											href={resolve('/(dashboard)/settings/storage')}
										>
											Manage in System → Disks & shares
										</a>
									</div>
									{#each nodeDisks as disk (disk.id)}
										<div class="flex flex-wrap items-center gap-1.5 text-xs">
											<span class="font-medium">{disk.name}</span>
											<Badge variant="outline" class="text-[10px]">{disk.tier}</Badge>
											{#if disk.remote}<Badge variant="outline" class="text-[10px]">Network</Badge
												>{/if}
											{#if disk.status !== 'ready'}<StatusBadge status={disk.status} />{/if}
											<span class="text-muted-foreground"
												>{formatBytes(disk.freeBytes)} free of {formatBytes(disk.sizeBytes)}</span
											>
										</div>
									{:else}
										<p class="text-xs text-muted-foreground">Only the system disk.</p>
									{/each}
								</div>
								{#if node.stats}
									<details class="group/raw">
										<summary
											class="flex cursor-pointer list-none items-center gap-1 text-xs text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"
										>
											<ChevronRightIcon
												class="size-3 transition-transform group-open/raw:rotate-90"
											/>
											Raw check-in data
										</summary>
										<pre
											class="mt-1.5 max-h-56 overflow-auto rounded-md border bg-muted p-3 font-mono text-xs leading-relaxed">{JSON.stringify(
												node.stats,
												null,
												2
											)}</pre>
									</details>
								{/if}
							</div>
						</details>
					</Card.Content>
				</Card.Root>
			{/each}
		</div>

		{#if recentRollouts.length > 0}
			<RecentRollouts rollouts={recentRollouts.slice(0, 5)} />
		{/if}

		<p class="text-xs text-muted-foreground">
			A machine shows offline after 30 seconds without a check-in, and alerts after {data.policies.nodeAlertMinutes}
			{data.policies.nodeAlertMinutes === 1 ? 'minute' : 'minutes'} (Alerts → System alerts).
			Draining moves apps and database replicas off a machine. Maintenance keeps them where they
			are: it only stops new placements, quiets the machine's alerts and makes fleet updates skip it.
		</p>
	{/if}
</div>

{#if !data.denied}
	<AddNodeDialog bind:open={addOpen} />
{/if}

{#if !data.denied && data.canUpdateFleet}
	<UpdateFleetDialog
		bind:open={fleetOpen}
		defaults={data.rolloutDefaults}
		targetVersion={data.targetVersion}
	/>
{/if}

{#if !data.denied && maintaining}
	<MaintenanceDialog bind:open={maintenanceOpen} node={maintaining} />
{/if}

{#if !data.denied && editing}
	<EditNodeDialog
		bind:open={editOpen}
		node={editing}
		reservedMemoryMb={capacityByNode.get(editing.id)?.reservedMemoryMb ?? 0}
		regionsEnabled={data.regionsEnabled}
	/>
{/if}

{#if result?.command}
	<SecretDialog
		bind:open={commandOpen}
		title="Join command"
		description="Run this on the machine you are adding, as root."
		value={result.command}
		multiline
	>
		{#if result.expiresAt}
			<p class="text-xs text-muted-foreground">
				Works once. Expires <time datetime={result.expiresAt}
					>{formatDateTime(result.expiresAt)}</time
				>. The machine appears on this page within seconds of running it.
			</p>
		{/if}
	</SecretDialog>
{/if}

{#if result?.rotatedToken}
	<SecretDialog
		bind:open={tokenOpen}
		title="New token{rotatedNode ? ` for ${rotatedNode.name}` : ''}"
		description="Set YOAL_NODE_TOKEN in /etc/yoal/agent.env on the node, then restart the agent."
		value={result.rotatedToken}
	/>
{/if}
