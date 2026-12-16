<script lang="ts">
	import { untrack } from 'svelte';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { resolve } from '$app/paths';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import {
		NODE_PRESETS,
		NODE_ROLE_ORDER,
		nodeRoleCopy,
		type NodePresetId
	} from '../../_lib/node-roles.js';

	/**
	 * Add a machine: say what it is for, optionally name it and give it a zone, and get a one-time
	 * join command. The network mode (almost always Yoal's own) is under Advanced.
	 */
	let {
		open = $bindable(false),
		/** Start on the full-member preset (from the high availability setup's links). */
		preset: initialPreset = 'worker'
	}: { open?: boolean; preset?: NodePresetId } = $props();

	let preset = $state<NodePresetId>(untrack(() => initialPreset));
	let advanced = $state(false);
	let placementOpen = $state(false);
	let networkMode = $state<'yoal' | 'external'>('yoal');
	const chosen = $derived(NODE_PRESETS.find((entry) => entry.id === preset)!);
</script>

<FormDialog
	bind:open
	icon={ServerIcon}
	title="Add a machine"
	description="Any Linux server that can reach this dashboard. You get one command to run on it."
	action="?/createToken"
	submitLabel="Create join command"
	size="lg"
>
	<Field.Group>
		<Field.Field>
			<Field.Label>What is this machine for?</Field.Label>
			<div class="space-y-2">
				{#each NODE_PRESETS as entry (entry.id)}
					<label
						class="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm hover:bg-muted/40 has-[:checked]:border-primary has-[:checked]:bg-primary/5"
					>
						<input
							type="radio"
							class="mt-0.5 size-4 accent-brand"
							value={entry.id}
							bind:group={preset}
						/>
						<span>
							<span class="font-medium">{entry.title}</span>
							<span class="block text-xs text-muted-foreground">{entry.summary}</span>
						</span>
					</label>
				{/each}
			</div>
			{#if preset === 'custom'}
				<div class="mt-2 grid gap-2 sm:grid-cols-2">
					{#each NODE_ROLE_ORDER as role (role)}
						<label class="flex items-start gap-2 text-sm">
							<input type="checkbox" name="roles" value={role} class="mt-0.5 size-4 accent-brand" />
							<span>
								{nodeRoleCopy[role].label}
								<span class="block text-xs text-muted-foreground">{nodeRoleCopy[role].does}</span>
							</span>
						</label>
					{/each}
				</div>
				<p class="text-xs text-muted-foreground">
					The join command can take these roles and no others. With none ticked the machine runs
					apps and holds data.
				</p>
			{:else}
				{#each chosen.roles as role (role)}<input type="hidden" name="roles" value={role} />{/each}
			{/if}
		</Field.Field>

		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="add-node-name">Name</Field.Label>
				<Input id="add-node-name" name="name" placeholder="node-b" maxlength={63} />
				<Field.Description
					>Optional. Left blank, the command has &lt;name&gt; to fill in.</Field.Description
				>
			</Field.Field>
			<Field.Field>
				<Field.Label for="add-node-zone">Zone</Field.Label>
				<Input
					id="add-node-zone"
					name="zone"
					placeholder="default"
					maxlength={32}
					class="font-mono text-sm"
				/>
				<Field.Description>
					Optional. Machines that fail together (one rack, one site) share a zone.
				</Field.Description>
			</Field.Field>
		</div>

		<div>
			<button
				type="button"
				class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
				aria-expanded={advanced}
				onclick={() => (advanced = !advanced)}
			>
				<ChevronRightIcon class="size-3 transition-transform {advanced ? 'rotate-90' : ''}" />
				Advanced: network
			</button>
			<!-- Kept in the form while closed, so the default is always sent. -->
			<div class="mt-2 space-y-2" class:hidden={!advanced}>
				<label class="flex items-start gap-2 text-sm">
					<input
						type="radio"
						name="networkMode"
						value="yoal"
						bind:group={networkMode}
						class="mt-1 size-4 accent-brand"
					/>
					<span>
						<span class="font-medium">Yoal network (recommended)</span>
						<span class="block text-xs text-muted-foreground">
							The machine generates its key locally and dials out; no inbound ports, no IP planning.
						</span>
					</span>
				</label>
				<label class="flex items-start gap-2 text-sm">
					<input
						type="radio"
						name="networkMode"
						value="external"
						bind:group={networkMode}
						class="mt-1 size-4 accent-brand"
					/>
					<span>
						<span class="font-medium">Existing private network</span>
						<span class="block text-xs text-muted-foreground">
							Use an address the edge already reaches (Tailscale, VPC or LAN). Behind NAT, like a
							homelab, the
							<a
								href={resolve('/(dashboard)/nodes/vpn')}
								class="font-medium text-foreground underline underline-offset-4"
								>WireGuard worker guide</a
							> sets up the tunnel and the command for you.
						</span>
					</span>
				</label>
			</div>
		</div>

		<!-- D453: the address goes into the command instead of a <tunnel-ip>:<port> placeholder. -->
		<Field.Field>
			<Field.Label for="add-node-address">
				{networkMode === 'external'
					? 'Address the edge reaches this machine on'
					: 'Public endpoint (optional)'}
			</Field.Label>
			<Input
				id="add-node-address"
				name="address"
				placeholder={networkMode === 'external' ? '100.64.0.7:8080' : '203.0.113.10'}
				maxlength={260}
				class="font-mono text-sm"
			/>
			<Field.Description>
				{#if networkMode === 'external'}
					host:port of the agent on your private network (Tailscale, VPC or LAN). Left blank, the
					command has &lt;address&gt;:&lt;port&gt; to fill in.
				{:else}
					The host or IP other machines dial for WireGuard, if the machine cannot work it out (behind
					NAT, several addresses). Usually blank.
				{/if}
			</Field.Description>
		</Field.Field>

		<div>
			<button
				type="button"
				class="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
				aria-expanded={placementOpen}
				onclick={() => (placementOpen = !placementOpen)}
			>
				<ChevronRightIcon class="size-3 transition-transform {placementOpen ? 'rotate-90' : ''}" />
				Advanced: labels and taints
			</button>
			<div class="mt-2 grid gap-4 sm:grid-cols-2" class:hidden={!placementOpen}>
				<Field.Field>
					<Field.Label for="add-node-labels">Labels</Field.Label>
					<textarea
						id="add-node-labels"
						name="labels"
						rows="2"
						placeholder="owner=media"
						class="min-h-16 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
					></textarea>
					<Field.Description>key=value, one per line. Placement selectors match them.</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="add-node-taints">Taints</Field.Label>
					<textarea
						id="add-node-taints"
						name="taints"
						rows="2"
						placeholder="gpu=true:NoSchedule"
						class="min-h-16 w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
					></textarea>
					<Field.Description>
						key=value:NoSchedule keeps work off unless it tolerates the taint; :PreferNoSchedule
						only when nothing else fits.
					</Field.Description>
				</Field.Field>
			</div>
		</div>

		<p class="text-xs text-muted-foreground">
			The token reaches the machine on standard input, never on a command line. The command works once and expires after an hour. The machine appears on this page after its
			first heartbeat, usually within seconds.
		</p>
	</Field.Group>
</FormDialog>
