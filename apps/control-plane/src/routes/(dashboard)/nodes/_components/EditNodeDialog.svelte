<script lang="ts">
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import type { NodeView } from '@yoal/core';
	import { NODE_STORAGE_DEFAULTS, formatTaint, type NodeRole } from '@yoal/contracts';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { NODE_ROLE_ORDER, nodeRoleCopy } from '../../_lib/node-roles.js';

	/**
	 * Edit one machine. The fields most people change sit on top: its name, its zone and what it
	 * may run. Addresses, labels, resource limits and storage paths are under Advanced; they stay
	 * in the form while it is closed, so saving never clears one.
	 */
	let {
		open = $bindable(false),
		node,
		reservedMemoryMb,
		regionsEnabled
	}: {
		open?: boolean;
		node: NodeView;
		/** Memory the node's workloads reserve now: the slice cannot go below it. */
		reservedMemoryMb: number;
		regionsEnabled: boolean;
	} = $props();

	// Seeded from the node each time the dialog opens for one.
	let name = $state('');
	let address = $state('');
	let sliceMemory = $state(1024);
	let cpuWeight = $state(200);
	let canBuild = $state(false);
	let zone = $state('default');
	let region = $state('default');
	let roles = $state<NodeRole[]>([]);
	let labels = $state('');
	let taints = $state('');
	let lan = $state('');
	let privateNetwork = $state('');
	let cpuBudget = $state('');
	let dataDir = $state('');
	let buildDir = $state('');
	let advanced = $state(false);

	let seededFor = '';
	$effect(() => {
		if (!open) {
			seededFor = '';
			return;
		}
		if (seededFor === node.id) return;
		seededFor = node.id;
		name = node.name;
		address = node.publicAddress ?? '';
		sliceMemory = node.sliceMemoryMb;
		cpuWeight = node.sliceCpuWeight;
		canBuild = node.canBuild;
		zone = node.zone;
		region = node.region ?? 'default';
		roles = [...node.roles];
		labels = Object.entries(node.labels)
			.map(([key, value]) => `${key}=${value}`)
			.join('\n');
		taints = node.taints.map((taint) => formatTaint(taint)).join('\n');
		lan = node.lanEndpoint ?? '';
		privateNetwork = node.privateNetwork ?? '';
		cpuBudget = node.cpuBudgetMillis === null ? '' : String(node.cpuBudgetMillis);
		dataDir = node.storage.dataDir ?? '';
		buildDir = node.storage.buildDir ?? '';
		advanced = false;
	});

	const storageChanging = $derived(
		(dataDir.trim() || null) !== node.storage.dataDir ||
			(buildDir.trim() || null) !== node.storage.buildDir
	);
</script>

<FormDialog
	bind:open
	icon={PencilIcon}
	title="Edit {node.name}"
	description="Changes reach the machine with its next check-in, usually within seconds."
	action="?/updateNode"
	submitLabel="Save node"
	size="lg"
>
	<input type="hidden" name="nodeId" value={node.id} />
	<Field.Group>
		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="node-name">Name</Field.Label>
				<Input id="node-name" name="name" bind:value={name} maxlength={120} required />
			</Field.Field>
			<Field.Field>
				<Field.Label for="node-zone">Zone</Field.Label>
				<Input
					id="node-zone"
					name="zone"
					bind:value={zone}
					placeholder="default"
					maxlength={32}
					class="font-mono text-sm"
				/>
				<Field.Description>
					Machines that fail together (one rack, one site, one provider location) share a zone.
				</Field.Description>
			</Field.Field>
			{#if regionsEnabled}
				<Field.Field>
					<Field.Label for="node-region">Region</Field.Label>
					<Input
						id="node-region"
						name="region"
						bind:value={region}
						placeholder="default"
						maxlength={32}
						class="font-mono text-sm"
					/>
					<Field.Description>
						The region this zone belongs to. Every machine in one zone names the same region.
					</Field.Description>
				</Field.Field>
			{/if}
		</div>

		<Field.Field>
			<Field.Label>What this machine may run</Field.Label>
			<div class="grid gap-2 sm:grid-cols-2">
				{#each NODE_ROLE_ORDER as role (role)}
					<label
						class="flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-sm hover:bg-muted/40 has-[:checked]:border-primary/60 has-[:checked]:bg-primary/5"
					>
						<input
							type="checkbox"
							name="roles"
							value={role}
							bind:group={roles}
							class="mt-0.5 size-4 accent-brand"
						/>
						<span>
							<span class="font-medium">{nodeRoleCopy[role].label}</span>
							<span class="ml-1 font-mono text-[11px] text-muted-foreground">{role}</span>
							<span class="block text-xs text-muted-foreground">{nodeRoleCopy[role].does}</span>
						</span>
					</label>
				{/each}
			</div>
			<Field.Description>
				Removing a role is refused while an app, database or storage instance still uses it.
			</Field.Description>
		</Field.Field>

		<Field.Field orientation="horizontal" class="gap-2">
			<Checkbox id="node-can-build" name="canBuild" value="1" bind:checked={canBuild} />
			<Field.Label for="node-can-build" class="font-normal">
				Builder: claim git builds on this machine, one at a time
			</Field.Label>
		</Field.Field>
		{#if canBuild && node.mode === 'edge'}
			<p class="text-xs text-muted-foreground">
				Builds on the edge share its CPU and memory with ingress. Each build is capped at 2 GB and
				200% CPU, but a small VPS may still slow down while one runs.
			</p>
		{/if}

		<Field.Separator />

		<div>
			<button
				type="button"
				class="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
				aria-expanded={advanced}
				onclick={() => (advanced = !advanced)}
			>
				<ChevronRightIcon class="size-3.5 transition-transform {advanced ? 'rotate-90' : ''}" />
				Advanced: addresses, labels, limits and storage
			</button>
		</div>

		<!-- Hidden, not removed: every field below is sent on save whether or not this is open. -->
		<div class="space-y-6" class:hidden={!advanced}>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="node-address">Address</Field.Label>
					<Input
						id="node-address"
						name="publicAddress"
						bind:value={address}
						placeholder="10.8.0.2:80"
						class="font-mono text-sm"
					/>
					<Field.Description>
						{node.mode === 'edge'
							? 'Informational on the edge.'
							: 'host:port the edge proxies to, usually the WireGuard address.'}
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="node-lan-endpoint">LAN endpoint</Field.Label>
					<Input
						id="node-lan-endpoint"
						name="lanEndpoint"
						bind:value={lan}
						placeholder="192.168.1.20:51820"
						class="font-mono text-sm"
					/>
					<Field.Description>
						This machine's WireGuard address on its LAN or provider private network. Machines that
						can reach each other there peer directly on it instead of over the public internet.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="node-private-network">Private network</Field.Label>
					<Input
						id="node-private-network"
						name="privateNetwork"
						bind:value={privateNetwork}
						placeholder="hetzner-vswitch"
						maxlength={32}
						class="font-mono text-sm"
					/>
					<Field.Description>
						A name shared by every machine on the same private network (a VPC, a vSwitch, a home
						LAN). Machines with the same name use each other's private endpoint, across zones. Leave
						blank to treat one zone as one LAN.
					</Field.Description>
				</Field.Field>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="node-labels">Labels</Field.Label>
					<Textarea
						id="node-labels"
						name="labels"
						bind:value={labels}
						rows={3}
						placeholder="tier=critical&#10;owner=media"
						class="font-mono text-sm"
					/>
					<Field.Description>
						One key=value per line. Placement constraints can match them; yoal.io/ is reserved.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="node-taints">Taints</Field.Label>
					<Textarea
						id="node-taints"
						name="taints"
						bind:value={taints}
						rows={3}
						placeholder="gpu=true:NoSchedule&#10;spot:PreferNoSchedule"
						class="font-mono text-sm"
					/>
					<Field.Description>
						One key=value:NoSchedule per line: only apps, functions and databases that tolerate it
						are placed here. :PreferNoSchedule uses the machine only when nothing else fits. What
						already runs here stays.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="node-cpu-budget">CPU budget (millis)</Field.Label>
					<Input
						id="node-cpu-budget"
						name="cpuBudgetMillis"
						type="number"
						min="100"
						max="1000000"
						bind:value={cpuBudget}
						placeholder="No explicit cap"
					/>
					<Field.Description>
						Optional reservation ceiling for this machine's workloads. Blank leaves it uncapped.
					</Field.Description>
				</Field.Field>
			</div>

			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="node-slice-memory">Memory for workloads (MB)</Field.Label>
					<Input
						id="node-slice-memory"
						name="sliceMemoryMb"
						type="number"
						min={Math.max(32, reservedMemoryMb)}
						max="65536"
						bind:value={sliceMemory}
					/>
					<Field.Description>
						MemoryMax for <code class="font-mono">yoal-workloads.slice</code> and the admission
						budget. {reservedMemoryMb} MB is reserved by workloads now, so you cannot go below that.
					</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="node-cpu-weight">CPU weight for workloads</Field.Label>
					<Input
						id="node-cpu-weight"
						name="sliceCpuWeight"
						type="number"
						min="1"
						max="10000"
						bind:value={cpuWeight}
					/>
					<Field.Description>
						CPUWeight relative to the other slices (systemd default 100). Lower it so the platform
						services win under contention.
					</Field.Description>
				</Field.Field>
			</div>

			<Field.Set>
				<Field.Legend variant="label">Storage</Field.Legend>
				<Field.Description>
					Move this machine's data to another disk or partition. Leave a field blank for the
					default. The machine copies the data, restarts the agent, then deletes the old copy. Sites
					keep serving throughout.
				</Field.Description>
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field>
						<Field.Label for="node-data-dir">Release cache and agent state</Field.Label>
						<Input
							id="node-data-dir"
							name="dataDir"
							bind:value={dataDir}
							placeholder={NODE_STORAGE_DEFAULTS.dataDir}
							class="font-mono text-sm"
						/>
						<Field.Description
							>What Caddy serves sites from. Use an empty or new directory.</Field.Description
						>
					</Field.Field>
					<Field.Field>
						<Field.Label for="node-build-dir">Build scratch</Field.Label>
						<Input
							id="node-build-dir"
							name="buildDir"
							bind:value={buildDir}
							placeholder={NODE_STORAGE_DEFAULTS.buildDir}
							class="font-mono text-sm"
						/>
						<Field.Description>One checkout per running build; nothing is copied.</Field.Description
						>
					</Field.Field>
				</div>
				{#if storageChanging}
					<p class="text-xs text-muted-foreground">
						Every parent directory must be reachable by the <code class="font-mono">yoal</code>
						user. A move waits for any running build to finish. Needs
						<code class="font-mono">yoal-storage.path</code> on the machine.
					</p>
				{/if}
			</Field.Set>
		</div>
	</Field.Group>
</FormDialog>
