<script lang="ts">
	import CheckIcon from '@lucide/svelte/icons/check';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import XIcon from '@lucide/svelte/icons/x';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { toast } from '#lib/inbox/toast.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import StatusDot from '#lib/components/yoal/StatusDot.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { formatDateTime } from '../../_lib/format.js';
	import CheckIssues from './_CheckIssues.svelte';
	import {
		HA_WORKLOAD_ROLES,
		machineNeeds,
		memberRoleInfo,
		missingMemberRoles,
		suggestZone,
		zoneIssue,
		type CheckRow,
		type HaMemberRole,
		type SetupMachine
	} from './_lib/ha-setup.js';

	/**
	 * The setup's Machines step, scoped to either the Workloads plane (`ingress`, `compute`, `data`)
	 * or the Control Plane (`control`). The server's checks decide when the step is done.
	 */
	let {
		machines,
		rows,
		canEdit,
		mode = 'workloads',
		onchange
	}: {
		/** Null when the viewer may not list nodes; the checks below still say what is missing. */
		machines: readonly SetupMachine[] | null;
		rows: readonly CheckRow[];
		canEdit: boolean;
		mode?: 'workloads' | 'controlPlane';
		/** Something about the machines changed: check again. */
		onchange: () => void;
	} = $props();

	const activeRoles = $derived<readonly HaMemberRole[]>(
		mode === 'controlPlane' ? ['control'] : HA_WORKLOAD_ROLES
	);
	const needs = $derived(machines ? machineNeeds(machines, { roles: activeRoles }) : []);
	const failing = $derived(rows.filter((row) => row.check.status !== 'pass'));

	// ------------------------------------------------------------------ existing machines

	let zoneDraft = $state<Record<string, string>>({});
	let saving = $state('');

	async function changed() {
		await invalidateAll();
		onchange();
	}

	function makeMember(machine: SetupMachine) {
		const missing = missingMemberRoles(machine, activeRoles);
		const isControl = mode === 'controlPlane';
		askConfirm({
			title: isControl
				? `Add control role to ${machine.name}?`
				: `Make ${machine.name} a workload HA member?`,
			description: `${machine.name} gains: ${missing.map((role) => memberRoleInfo[role].label.toLowerCase()).join(', ')}. ${
				missing.includes('ingress')
					? 'A machine that serves traffic receives the shared certificate and session secrets, so only do this for a machine you trust with them. '
					: ''
			}Nothing moves onto it until you finish the setup.`,
			confirmLabel: isControl ? 'Add control role' : 'Make workload member',
			action: '?/setMachine',
			fields: isControl ? { nodeId: machine.id, control: '1' } : { nodeId: machine.id, workloads: '1' },
			apply: false,
			onResult: async (result) => {
				if (result.type === 'success') await changed();
			}
		});
	}

	async function saveZone(machine: SetupMachine) {
		const zone = (zoneDraft[machine.id] ?? '').trim();
		if (!zone || zone === machine.zone || zoneIssue(zone)) return;
		saving = machine.id;
		const result = await runAction('?/setMachine', { nodeId: machine.id, zone }, { apply: false });
		saving = '';
		if (result.type === 'success') {
			delete zoneDraft[machine.id];
			await changed();
		}
	}

	// ------------------------------------------------------------------ a new machine

	let adding = $state(false);
	let newName = $state('');
	let newZone = $state('');
	let creating = $state(false);
	let join = $state<{ command: string; expiresAt: string | null; count: number } | null>(null);
	const newZoneIssue = $derived(newZone.trim() ? zoneIssue(newZone) : null);

	function startAdding() {
		adding = true;
		join = null;
		newZone = suggestZone(machines ?? []);
	}

	async function createJoin() {
		creating = true;
		const result = await runAction(
			'?/joinCommand',
			{ roles: activeRoles.join(','), zone: newZone.trim(), name: newName.trim() },
			{ apply: false, toast: false }
		);
		creating = false;
		if (result.type === 'success') {
			const data = result.data as { command?: string; expiresAt?: string } | undefined;
			if (data?.command)
				join = {
					command: data.command,
					expiresAt: data.expiresAt ?? null,
					count: machines?.length ?? 0
				};
		} else {
			const message =
				result.type === 'failure'
					? (result.data as { message?: string } | undefined)?.message
					: null;
			toast.error(message ?? 'Could not create the join command.');
		}
	}

	// While a join command is waiting to be run, refresh when a join activity moves (D315): the
	// machine enrolling and its first heartbeat both update it.
	$effect(() => {
		if (!join) return;
		return inbox.refreshOn(
			(activity) => activity.source === 'node-join',
			() => invalidateAll()
		);
	});
	$effect(() => {
		if (join && machines && machines.length > join.count) {
			join = null;
			adding = false;
			newName = '';
			onchange();
		}
	});
</script>

<div class="space-y-4">
	<p class="text-sm text-muted-foreground">
		{#if mode === 'controlPlane'}
			Control-plane warm standby needs at least two online machines with the
			<span class="font-medium text-foreground">control</span> role in different
			<span class="font-medium text-foreground">zones</span>. Leave Control Plane in single mode if
			you only want Workloads and Agent HA.
		{:else}
			Workloads HA needs at least two machines that serve traffic, run apps and hold database
			replicas, in different <span class="font-medium text-foreground">zones</span> (no second
			control-plane host is needed).
		{/if}
	</p>

	{#if machines}
		<ul class="flex flex-wrap gap-2" aria-label="What high availability needs">
			{#each needs as need (need.id)}
				<li
					class="flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs {need.met
						? 'text-muted-foreground'
						: 'border-warning/50 bg-warning/5'}"
					title={need.missing || undefined}
					data-need={need.id}
					data-met={need.met}
				>
					{#if need.met}
						<CheckIcon class="size-3.5 text-success" aria-hidden="true" />
					{:else}
						<XIcon class="size-3.5 text-warning" aria-hidden="true" />
					{/if}
					<span class="font-medium text-foreground">{need.label}</span>
					<span class="tabular-nums">{Math.min(need.have, need.need)} of {need.need}</span>
				</li>
			{/each}
		</ul>

		<ul class="divide-y rounded-md border">
			{#each machines as machine (machine.id)}
				{@const missing = missingMemberRoles(machine, activeRoles)}
				{@const draft = zoneDraft[machine.id] ?? machine.zone}
				{@const draftIssue = draft !== machine.zone ? zoneIssue(draft) : null}
				<li
					class="flex flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5"
					data-machine={machine.name}
				>
					<div class="flex min-w-40 flex-1 items-center gap-2">
						<StatusDot status={machine.status} />
						<span class="truncate text-sm font-medium">{machine.name}</span>
						{#if machine.edge}<Badge variant="secondary">This control plane</Badge>{/if}
						{#if !machine.online}<Badge variant="warning">{machine.status}</Badge>{/if}
					</div>
					<div class="flex flex-wrap gap-1" aria-label="Roles of {machine.name}">
						{#each activeRoles as role (role)}
							{@const has = machine.roles.includes(role)}
							<span
								class="inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] {has
									? 'border-success/30 bg-success/10 text-foreground'
									: 'border-dashed text-muted-foreground'}"
								title={memberRoleInfo[role].does}
							>
								{#if has}<CheckIcon class="size-3 text-success" aria-hidden="true" />{/if}
								{memberRoleInfo[role].label}
							</span>
						{/each}
					</div>
					<div class="flex items-center gap-1.5">
						<label class="text-xs text-muted-foreground" for="zone-{machine.id}">Zone</label>
						<Input
							id="zone-{machine.id}"
							class="h-7 w-28 font-mono text-xs"
							value={draft}
							disabled={!canEdit || saving === machine.id}
							aria-invalid={draftIssue ? 'true' : undefined}
							title={draftIssue ?? undefined}
							oninput={(event) => (zoneDraft[machine.id] = event.currentTarget.value)}
							onkeydown={(event) => event.key === 'Enter' && void saveZone(machine)}
						/>
						{#if draft.trim() !== machine.zone}
							<Button
								size="sm"
								variant="outline"
								class="h-7 px-2 text-xs"
								disabled={Boolean(draftIssue) || saving === machine.id}
								onclick={() => saveZone(machine)}>Save</Button
							>
						{/if}
					</div>
					{#if canEdit && missing.length > 0}
						<Button
							size="sm"
							variant="outline"
							class="h-7 px-2 text-xs"
							onclick={() => makeMember(machine)}
						>
							{mode === 'controlPlane' ? 'Add control role' : 'Make workload member'}
						</Button>
					{/if}
				</li>
			{/each}
		</ul>
	{/if}

	{#if failing.length > 0}
		<CheckIssues rows={failing} />
	{/if}

	{#if canEdit}
		{#if !adding}
			<div class="flex flex-wrap items-center gap-3">
				<Button size="sm" variant="outline" onclick={startAdding}><PlusIcon />Add a machine</Button>
				<a
					class="text-xs text-muted-foreground underline-offset-4 hover:underline"
					href={resolve('/(dashboard)/nodes')}
				>
					All machine settings are on the Servers page
				</a>
			</div>
		{:else}
			<div class="space-y-3 rounded-md border bg-muted/30 p-3">
				<p class="text-sm font-medium">Add a machine as a full member</p>
				{#if !join}
					<div class="flex flex-wrap items-end gap-3">
						<label class="text-xs">
							<span class="mb-1 block text-muted-foreground">Name (optional)</span>
							<Input
								class="h-8 w-40 text-sm"
								bind:value={newName}
								placeholder="node-b"
								maxlength={63}
							/>
						</label>
						<label class="text-xs">
							<span class="mb-1 block text-muted-foreground">Zone</span>
							<Input
								class="h-8 w-36 font-mono text-sm"
								bind:value={newZone}
								aria-invalid={newZoneIssue ? 'true' : undefined}
								maxlength={32}
							/>
						</label>
						<Button size="sm" disabled={creating || Boolean(newZoneIssue)} onclick={createJoin}>
							{creating ? 'Creating…' : 'Create join command'}
						</Button>
						<Button size="sm" variant="ghost" onclick={() => (adding = false)}>Cancel</Button>
					</div>
					<p class="text-xs text-muted-foreground">
						{newZoneIssue ??
							'Use a zone your other machines are not in. The machine can be any Linux server that reaches this dashboard; it needs no inbound ports.'}
					</p>
				{:else}
					<p class="text-xs text-muted-foreground">
						Run this on the new machine as root. It installs the agent and joins with every member
						role. The command works once{#if join.expiresAt}
							and expires {formatDateTime(join.expiresAt)}{/if}.
					</p>
					<pre
						class="overflow-x-auto rounded-md border bg-background px-3 py-2 font-mono text-xs break-all whitespace-pre-wrap select-all">{join.command}</pre>
					<div class="flex flex-wrap items-center gap-3">
						<CopyButton value={join.command} label="Copy command" />
						<span class="text-xs text-muted-foreground" role="status">
							Waiting for the machine to appear here…
						</span>
						<Button size="sm" variant="ghost" onclick={() => ((join = null), (adding = false))}
							>Done</Button
						>
					</div>
				{/if}
			</div>
		{/if}
	{:else}
		<p class="text-xs text-muted-foreground">
			A platform admin adds machines and changes their roles and zones on the Servers page.
		</p>
	{/if}
</div>
