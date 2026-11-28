<script lang="ts">
	import { untrack } from 'svelte';
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import CombineIcon from '@lucide/svelte/icons/combine';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import XIcon from '@lucide/svelte/icons/x';
	import {
		DEFAULT_POOL_TIERING,
		POOL_MOUNT_ROOT,
		type PoolMemberRole,
		type PoolTiering,
		type PoolView,
		type StorageTier
	} from '@yoal/contracts';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { formatBytes } from '../../../_lib/format.js';
	import {
		memberHints,
		membersInput,
		tierTone,
		type Candidate,
		type MemberDraft,
		type PoolDiskOption
	} from './pools.js';

	/**
	 * Create a disk pool, or edit one (`pool` set). Members are nested, so they travel as one hidden
	 * JSON field (`members`), and so do the tiering settings (`tiering`); the action parses both and
	 * the service validates them. When editing, each is sent only if it changed, because the service
	 * restarts every daemon when either is present.
	 *
	 * State is read from the props once, when the dialog is created; the panel re-creates it (with a
	 * `{#key}`) each time it opens, so a background refresh never resets what is being typed.
	 */
	let {
		open = $bindable(false),
		candidates,
		pool = null
	}: { open?: boolean; candidates: Candidate[]; pool?: PoolView | null } = $props();

	const initial = untrack(() => ({ pool, candidates }));
	const editing = initial.pool;
	const MAX_MEMBERS = 9;

	let nextKey = 0;
	function draft(role: PoolMemberRole, nodeId: string, extra: Partial<MemberDraft> = {}): MemberDraft {
		nextKey += 1;
		return { key: nextKey, nodeId, role, mode: 'async', network: 'overlay', diskIds: [], ...extra };
	}

	function startRows(): { primary: MemberDraft; replicas: MemberDraft[]; witness: MemberDraft | null } {
		if (editing) {
			const fromView = (role: PoolMemberRole) =>
				editing.members
					.filter((member) => member.role === role)
					.map((member) =>
						draft(role, member.nodeId, {
							mode: member.mode,
							network: member.network,
							// A disk already draining stays unchecked: it keeps draining unless it is ticked again.
							diskIds: member.disks.filter((disk) => !disk.draining).map((disk) => disk.id)
						})
					);
			return {
				primary: fromView('primary')[0] ?? draft('primary', ''),
				replicas: fromView('replica'),
				witness: fromView('witness')[0] ?? null
			};
		}
		const capable = initial.candidates.filter((candidate) => candidate.capable);
		const first = capable.find((candidate) => candidate.disks.length > 0) ?? capable[0];
		return { primary: draft('primary', first?.nodeId ?? ''), replicas: [], witness: null };
	}

	const start = startRows();
	let primary = $state<MemberDraft>(start.primary);
	let replicas = $state<MemberDraft[]>(start.replicas);
	let witness = $state<MemberDraft | null>(start.witness);
	/** A witness outside Yoal (a Raspberry Pi): a name and the IP address the members reach it on. */
	let external = $state<{ name: string; host: string } | null>(
		editing?.externalWitness ? { name: editing.externalWitness.name, host: editing.externalWitness.host } : null
	);
	const externalJson = $derived(JSON.stringify(external ? { name: external.name.trim(), host: external.host.trim() } : null));
	const startExternalJson = JSON.stringify(
		editing?.externalWitness ? { name: editing.externalWitness.name, host: editing.externalWitness.host } : null
	);
	const sendExternal = $derived(editing ? externalJson !== startExternalJson : external !== null);

	let name = $state(editing?.name ?? '');
	let tier = $state<StorageTier>(editing?.tier ?? 'fast');
	let minFreeGb = $state<number>(editing?.minFreeGb ?? 10);
	const startTiering: PoolTiering = editing?.tiering ?? DEFAULT_POOL_TIERING;
	let tieringEnabled = $state(startTiering.enabled);
	let highPct = $state(Math.round(startTiering.fastHighWatermark * 100));
	let lowPct = $state(Math.round(startTiering.fastLowWatermark * 100));
	let promoteAfterHits = $state<number>(startTiering.promoteAfterHits);
	let minResidencySeconds = $state<number>(startTiering.minResidencySeconds);
	let moverRateMBps = $state<number>(startTiering.moverRateMBps);

	/** Disks each member has in the pool now: unticking one drains it (POOLFS §3.4.1). */
	const inPool = new Map(
		(editing?.members ?? []).map((member) => [member.nodeId, new Set(member.disks.map((disk) => disk.id))])
	);

	const rows = $derived([primary, ...replicas, ...(witness ? [witness] : [])]);
	const clustered = $derived(rows.length > 1);
	const byNode = $derived(new Map(candidates.map((candidate) => [candidate.nodeId, candidate])));

	/** A number input's value; an emptied input binds `null`, which falls back to the default. */
	function num(value: unknown, fallback: number): number {
		if (value === null || value === undefined || value === '') return fallback;
		const parsed = typeof value === 'number' ? value : Number(value);
		return Number.isFinite(parsed) ? parsed : fallback;
	}

	function tieringValue(enabled: boolean, high: number, low: number, hits: number, residency: number, rate: number): PoolTiering {
		return {
			enabled,
			fastHighWatermark: Math.round(high) / 100,
			fastLowWatermark: Math.round(low) / 100,
			promoteAfterHits: Math.round(hits),
			minResidencySeconds: Math.round(residency),
			moverRateMBps: Math.round(rate)
		};
	}

	const tieringJson = $derived(
		JSON.stringify(
			tieringValue(
				tieringEnabled,
				num(highPct, 85),
				num(lowPct, 70),
				num(promoteAfterHits, 2),
				num(minResidencySeconds, 600),
				num(moverRateMBps, 200)
			)
		)
	);
	const startTieringJson = JSON.stringify(
		tieringValue(
			startTiering.enabled,
			startTiering.fastHighWatermark * 100,
			startTiering.fastLowWatermark * 100,
			startTiering.promoteAfterHits,
			startTiering.minResidencySeconds,
			startTiering.moverRateMBps
		)
	);
	const membersJson = $derived(JSON.stringify(membersInput(rows)));
	const startMembersJson = JSON.stringify(
		membersInput([start.primary, ...start.replicas, ...(start.witness ? [start.witness] : [])])
	);
	const sendTiering = $derived(!editing || tieringJson !== startTieringJson);
	const sendMembers = $derived(!editing || membersJson !== startMembersJson);

	const hints = $derived(memberHints(rows, candidates));
	const capableCount = $derived(candidates.filter((candidate) => candidate.capable).length);

	/** Disks a node can put in this pool: its free candidates plus, when editing, the ones already in. */
	function diskOptions(nodeId: string): PoolDiskOption[] {
		const own: PoolDiskOption[] = (editing?.members.find((member) => member.nodeId === nodeId)?.disks ?? []).map(
			(disk) => ({
				id: disk.id,
				name: disk.name,
				tier: disk.tier,
				sizeBytes: disk.totalBytes,
				freeBytes: disk.freeBytes
			})
		);
		const free = byNode.get(nodeId)?.disks ?? [];
		return [...own, ...free.filter((disk) => !own.some((item) => item.id === disk.id))];
	}

	/** Nodes already used by a row other than `row`. */
	function takenBy(row: MemberDraft): Set<string> {
		return new Set(rows.filter((other) => other.key !== row.key).map((other) => other.nodeId));
	}

	function firstFreeNode(): string {
		const taken = new Set(rows.map((row) => row.nodeId));
		return candidates.find((candidate) => candidate.capable && !taken.has(candidate.nodeId))?.nodeId ?? '';
	}

	const canAddMember = $derived(rows.length < MAX_MEMBERS && firstFreeNode() !== '');

	function addReplica() {
		replicas.push(draft('replica', firstFreeNode()));
	}

	function removeReplica(key: number) {
		replicas = replicas.filter((row) => row.key !== key);
	}

	function addWitness() {
		witness = draft('witness', firstFreeNode());
	}

	function addExternalWitness() {
		external = { name: 'pi', host: '' };
	}

	function toggleDisk(row: MemberDraft, id: string, on: boolean) {
		const rest = row.diskIds.filter((item) => item !== id);
		row.diskIds = on ? [...rest, id] : rest;
	}

	/** A row moved to another node: its disks belong to the old one, and so may its network. */
	function nodeChanged(row: MemberDraft, nodeId: string) {
		row.diskIds = [];
		if (row.network === 'private' && !byNode.get(nodeId)?.privateNetwork) row.network = 'overlay';
	}

	function nodeLabel(candidate: Candidate): string {
		const parts = [candidate.nodeName];
		if (!candidate.capable) parts.push('(update its agent)');
		else if (candidate.privateNetwork) parts.push(`· ${candidate.privateNetwork}`);
		return parts.join(' ');
	}
</script>

{#snippet nodeSelect(row: MemberDraft, id: string, label: string, locked: boolean)}
	{@const taken = takenBy(row)}
	<Field.Field>
		<Field.Label for={id}>{label}</Field.Label>
		<NativeSelect.Root
			{id}
			class="w-full"
			bind:value={row.nodeId}
			disabled={locked}
			onchange={(event) => nodeChanged(row, event.currentTarget.value)}
		>
			{#if !row.nodeId}<NativeSelect.Option value="" disabled>Pick a node</NativeSelect.Option>{/if}
			{#each candidates as candidate (candidate.nodeId)}
				<NativeSelect.Option
					value={candidate.nodeId}
					disabled={!candidate.capable || taken.has(candidate.nodeId)}
					>{nodeLabel(candidate)}</NativeSelect.Option
				>
			{/each}
		</NativeSelect.Root>
		{#if locked}
			<Field.Description>The primary of a pool cannot change.</Field.Description>
		{/if}
	</Field.Field>
{/snippet}

{#snippet networkSelect(row: MemberDraft, id: string)}
	{@const network = byNode.get(row.nodeId)?.privateNetwork ?? null}
	<Field.Field>
		<Field.Label for={id}>Network</Field.Label>
		<NativeSelect.Root {id} class="w-full" bind:value={row.network}>
			<NativeSelect.Option value="overlay">Overlay (encrypted)</NativeSelect.Option>
			<NativeSelect.Option value="private" disabled={!network}
				>{network ? `Private network “${network}”` : 'Private network (none named)'}</NativeSelect.Option
			>
		</NativeSelect.Root>
	</Field.Field>
{/snippet}

{#snippet diskPicker(row: MemberDraft)}
	{@const options = diskOptions(row.nodeId)}
	{@const node = byNode.get(row.nodeId)}
	<fieldset class="space-y-1">
		<legend class="mb-1 text-xs font-medium text-muted-foreground">
			Disks on {node?.nodeName ?? 'this node'}
		</legend>
		{#each options as disk (disk.id)}
			{@const inputId = `pool-disk-${row.key}-${disk.id}`}
			{@const leaving = (inPool.get(row.nodeId)?.has(disk.id) ?? false) && !row.diskIds.includes(disk.id)}
			<label
				for={inputId}
				class="flex cursor-pointer flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm has-[:disabled]:cursor-default"
			>
				<input
					type="checkbox"
					id={inputId}
					class="size-4 accent-brand"
					checked={row.diskIds.includes(disk.id)}
					onchange={(event) => toggleDisk(row, disk.id, event.currentTarget.checked)}
				/>
				<span class="font-medium">{disk.name}</span>
				<Badge variant={tierTone[disk.tier]}>{disk.tier}</Badge>
				{#if leaving}
					<span class="text-xs text-warning" title="Its files move to this node's other disks first; it leaves the pool once empty">
						drains, then leaves
					</span>
				{/if}
				<span class="ml-auto text-xs text-muted-foreground">
					{disk.sizeBytes ? formatBytes(disk.sizeBytes) : 'size unknown'}{disk.freeBytes !== null
						? ` · ${formatBytes(disk.freeBytes)} free`
						: ''}
				</span>
			</label>
		{:else}
			<p class="text-xs text-muted-foreground">
				{row.nodeId
					? 'No free disks on this node. Add one under Disks below; a disk already in a pool cannot join another.'
					: 'Pick a node first.'}
			</p>
		{/each}
	</fieldset>
{/snippet}

<FormDialog
	bind:open
	icon={CombineIcon}
	size="lg"
	title={editing ? `Edit ${editing.name}` : 'Add a disk pool'}
	description={editing
		? 'Changing members, tiering or the free-space floor restarts the pool on each node, so its files are unavailable for a few seconds. The primary node stays. A disk you untick is drained first: its files move to that node’s other disks, then it leaves.'
		: `Joins disks into one filesystem at ${POOL_MOUNT_ROOT}/<name>. Nothing is formatted: each disk keeps its own files, and the pool stores its files under yoal/pool/ on each disk.`}
	action={editing ? '?/updatePool' : '?/createPool'}
	submitLabel={editing ? 'Save' : 'Create pool'}
>
	{#if editing}<input type="hidden" name="id" value={editing.id} />{/if}
	{#if sendMembers}<input type="hidden" name="members" value={membersJson} />{/if}
	{#if sendTiering}<input type="hidden" name="tiering" value={tieringJson} />{/if}
	{#if sendExternal}<input type="hidden" name="externalWitness" value={externalJson} />{/if}

	{#if capableCount === 0 && !editing}
		<p class="flex items-start gap-1.5 text-xs text-warning">
			<TriangleAlertIcon class="mt-0.5 size-3.5 shrink-0" />No node can run disk pools yet. Update a
			node’s agent, then come back.
		</p>
	{/if}

	<div class="grid gap-4 sm:grid-cols-2">
		{#if !editing}
			<Field.Field>
				<Field.Label for="pool-name">Name</Field.Label>
				<Input
					id="pool-name"
					name="name"
					required
					minlength={3}
					maxlength={32}
					pattern={'[a-z][a-z0-9\\-]{1,30}[a-z0-9]'}
					placeholder="media"
					bind:value={name}
					class="font-mono text-sm"
					autocomplete="off"
				/>
				<Field.Description>
					3–32 lowercase letters, digits and dashes. Mounted at {POOL_MOUNT_ROOT}/{name || '<name>'}.
				</Field.Description>
			</Field.Field>
		{/if}
		<Field.Field>
			<Field.Label for="pool-tier">Counts as</Field.Label>
			<NativeSelect.Root id="pool-tier" name="tier" class="w-full" bind:value={tier}>
				<NativeSelect.Option value="fast">Fast storage</NativeSelect.Option>
				<NativeSelect.Option value="bulk">Bulk storage</NativeSelect.Option>
			</NativeSelect.Root>
			<Field.Description>The tier services see when they are stored on the pool.</Field.Description>
		</Field.Field>
	</div>

	<!-- Primary -->
	<div class="space-y-3 rounded-md border p-3">
		<div class="flex items-center gap-2">
			<Badge variant="brand">primary</Badge>
			<span class="text-xs text-muted-foreground">The node that writes. Its disks hold the pool.</span>
		</div>
		<div class="grid gap-3 {clustered ? 'sm:grid-cols-2' : ''}">
			{@render nodeSelect(primary, 'pool-primary-node', 'Node', !!editing)}
			{#if clustered}{@render networkSelect(primary, 'pool-primary-network')}{/if}
		</div>
		{@render diskPicker(primary)}
	</div>

	<!-- Replicas -->
	{#each replicas as row, index (row.key)}
		<div class="space-y-3 rounded-md border p-3">
			<div class="flex items-center gap-2">
				<Badge variant="info">replica</Badge>
				<span class="text-xs text-muted-foreground">Keeps a full copy on its own disks.</span>
				<Button
					variant="ghost"
					size="icon-xs"
					class="ml-auto"
					aria-label="Remove replica {index + 1}"
					onclick={() => removeReplica(row.key)}
				>
					<XIcon />
				</Button>
			</div>
			<div class="grid gap-3 sm:grid-cols-3">
				{@render nodeSelect(row, `pool-replica-node-${row.key}`, 'Node', false)}
				<Field.Field>
					<Field.Label for="pool-replica-mode-{row.key}">Replication</Field.Label>
					<NativeSelect.Root id="pool-replica-mode-{row.key}" class="w-full" bind:value={row.mode}>
						<NativeSelect.Option value="async">Async: may be behind</NativeSelect.Option>
						<NativeSelect.Option value="sync">Sync: every write waits for it</NativeSelect.Option>
					</NativeSelect.Root>
				</Field.Field>
				{@render networkSelect(row, `pool-replica-network-${row.key}`)}
			</div>
			{@render diskPicker(row)}
		</div>
	{/each}

	<!-- Witness -->
	{#if witness}
		<div class="space-y-3 rounded-md border p-3">
			<div class="flex items-center gap-2">
				<Badge variant="neutral">witness</Badge>
				<span class="text-xs text-muted-foreground">Stores no files; only votes on who may write.</span>
				<Button
					variant="ghost"
					size="icon-xs"
					class="ml-auto"
					aria-label="Remove the witness"
					onclick={() => (witness = null)}
				>
					<XIcon />
				</Button>
			</div>
			<div class="grid gap-3 sm:grid-cols-2">
				{@render nodeSelect(witness, 'pool-witness-node', 'Node', false)}
				{@render networkSelect(witness, 'pool-witness-network')}
			</div>
		</div>
	{/if}

	<!-- External witness -->
	{#if external}
		<div class="space-y-3 rounded-md border p-3">
			<div class="flex items-center gap-2">
				<Badge variant="neutral">external witness</Badge>
				<span class="text-xs text-muted-foreground"
					>A machine outside Yoal (a Raspberry Pi is enough). After saving, its card shows the install script.</span
				>
				<Button
					variant="ghost"
					size="icon-xs"
					class="ml-auto"
					aria-label="Remove the external witness"
					onclick={() => (external = null)}
				>
					<XIcon />
				</Button>
			</div>
			<div class="grid gap-3 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="pool-external-name">Name</Field.Label>
					<Input id="pool-external-name" bind:value={external.name} maxlength={32} />
				</Field.Field>
				<Field.Field>
					<Field.Label for="pool-external-host">IP address</Field.Label>
					<Input id="pool-external-host" bind:value={external.host} placeholder="192.168.1.9" />
					<Field.Description>The members dial it here, on the pool’s port.</Field.Description>
				</Field.Field>
			</div>
		</div>
	{/if}

	<div class="flex flex-wrap gap-2">
		<Button variant="outline" size="sm" disabled={!canAddMember} onclick={addReplica}>
			<PlusIcon />Add replica
		</Button>
		{#if !witness && !external}
			<Button variant="outline" size="sm" disabled={!canAddMember} onclick={addWitness}>
				<PlusIcon />Add witness
			</Button>
			<Button variant="outline" size="sm" onclick={addExternalWitness}>
				<PlusIcon />Add external witness
			</Button>
		{/if}
	</div>

	{#if hints.length > 0}
		<ul class="space-y-1">
			{#each hints as hint (hint)}
				<li class="flex items-start gap-1.5 text-xs text-warning">
					<TriangleAlertIcon class="mt-0.5 size-3 shrink-0" />{hint}
				</li>
			{/each}
		</ul>
	{/if}
	{#if clustered}
		<p class="text-xs text-muted-foreground">
			Sync replication needs both nodes on the same named private network. The private network
			option needs every member on the same one; otherwise use the overlay.
		</p>
	{/if}

	<!-- Advanced -->
	<details class="group rounded-md border px-3 py-2">
		<summary
			class="inline-flex cursor-pointer list-none items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
		>
			<ChevronRightIcon class="size-3.5 transition-transform group-open:rotate-90" />
			Advanced
		</summary>
		<div class="mt-3 space-y-4">
			<Field.Field orientation="horizontal" class="gap-2">
				<input
					type="checkbox"
					id="pool-tiering-enabled"
					class="size-4 accent-brand"
					bind:checked={tieringEnabled}
				/>
				<Field.Label for="pool-tiering-enabled" class="font-normal"
					>Move hot files to fast disks and cold ones off them</Field.Label
				>
			</Field.Field>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="pool-high">Make room on fast disks above (%)</Field.Label>
					<Input
						id="pool-high"
						type="number"
						min={50}
						max={98}
						step={1}
						bind:value={highPct}
						disabled={!tieringEnabled}
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="pool-low">…down to (%)</Field.Label>
					<Input
						id="pool-low"
						type="number"
						min={30}
						max={95}
						step={1}
						bind:value={lowPct}
						disabled={!tieringEnabled}
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="pool-hits">Opens within an hour that make a file hot</Field.Label>
					<Input
						id="pool-hits"
						type="number"
						min={1}
						max={100}
						step={1}
						bind:value={promoteAfterHits}
						disabled={!tieringEnabled}
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="pool-residency">Keep a moved file in place for (seconds)</Field.Label>
					<Input
						id="pool-residency"
						type="number"
						min={0}
						max={86400}
						step={1}
						bind:value={minResidencySeconds}
						disabled={!tieringEnabled}
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="pool-rate">Mover speed limit (MB/s)</Field.Label>
					<Input
						id="pool-rate"
						type="number"
						min={1}
						max={10000}
						step={1}
						bind:value={moverRateMBps}
						disabled={!tieringEnabled}
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="pool-min-free">Keep free on each disk (GB)</Field.Label>
					<Input
						id="pool-min-free"
						name="minFreeGb"
						type="number"
						min={0}
						max={10000}
						step={1}
						bind:value={minFreeGb}
					/>
					<Field.Description>New files go to another disk once one has less than this.</Field.Description>
				</Field.Field>
			</div>
			{#if tieringEnabled && num(lowPct, 70) >= num(highPct, 85)}
				<p class="flex items-start gap-1.5 text-xs text-warning">
					<TriangleAlertIcon class="mt-0.5 size-3 shrink-0" />The second fill must be below the
					first: the mover makes room from the first down to the second.
				</p>
			{/if}
		</div>
	</details>
</FormDialog>
