<script lang="ts">
	import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
	import ServerIcon from '@lucide/svelte/icons/server';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import type { PoolMemberView } from '@yoal/contracts';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { formatBytes, formatRelative } from '../../../_lib/format.js';
	import UsageBar from './UsageBar.svelte';
	import { daemonStateTone, modeHint, roleBadge, STALE_MS, tierTone } from './pools.js';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';

	/** One node's part in a pool: its role, address, disks and the daemon's last report. */
	let {
		member,
		nodeName,
		clustered,
		anchor
	}: {
		member: PoolMemberView;
		/** DOM id, so the pool's health line can link here. */
		anchor?: string;
		/** Node id → name, for replica and primary ids in the status. */
		nodeName: (id: string) => string;
		/** More than one member, so addresses and modes matter. */
		clustered: boolean;
	} = $props();

	const status = $derived(member.status);
	const stale = $derived(
		member.statusAt !== null && Date.now() - new Date(member.statusAt).getTime() > STALE_MS
	);

	const degradedText = $derived.by(() => {
		const names = (status?.degraded ?? []).map(nodeName);
		const one = names.length === 1;
		return `The sync ${one ? 'replica' : 'replicas'} ${names.join(', ')} fell behind and ${one ? 'runs' : 'run'} async until caught up. Writes do not wait for ${one ? 'it' : 'them'} meanwhile.`;
	});

	/** Files moved between fast and bulk disks; `failed` is rendered separately, in red. */
	const moverText = $derived.by(() => {
		const mover = status?.mover;
		if (!mover) return '';
		const n = (value: number) => value.toLocaleString('en-GB');
		const parts = [
			`${n(mover.promoted)} promoted to fast disks`,
			`${n(mover.demoted)} demoted`,
			`${formatBytes(mover.bytes)} moved`
		];
		if (mover.aborted > 0) parts.push(`${n(mover.aborted)} aborted`);
		return parts.join(', ');
	});

	/** Prefer the daemon's own numbers for each disk; fall back to the disk registry. */
	const disks = $derived(
		member.disks.map((disk) => {
			const reported = status?.branches.find((branch) => branch.diskId === disk.id);
			return {
				...disk,
				sizeBytes: reported?.totalBytes ?? disk.totalBytes,
				freeBytes: reported?.freeBytes ?? disk.freeBytes
			};
		})
	);
</script>

<div id={anchor} class="scroll-mt-20 space-y-2 rounded-md border px-3 py-2.5 text-sm target:ring-2 target:ring-ring">
	<div class="flex flex-wrap items-center gap-2">
		<ServerIcon class="size-3.5 text-muted-foreground" />
		<span class="font-medium">{member.nodeName}</span>
		<Badge variant={roleBadge[member.role].tone}>{roleBadge[member.role].label}</Badge>
		{#if clustered && member.acting}
			<Badge variant="success" title="This member's daemon holds the pool's lease: the writable copy is here">holds the lease</Badge>
		{/if}
		{#if member.role === 'replica'}
			<Badge variant="outline" title={modeHint[member.mode]}>{member.mode}</Badge>
			<span class="text-xs text-muted-foreground">{modeHint[member.mode]}</span>
		{/if}
		{#if clustered}
			<span class="ml-auto flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
				<Badge variant="outline">{member.network}</Badge>
				{#if member.address}
					<span class="font-mono">{member.address}</span>
				{:else}
					<span class="text-warning">no address on this network yet</span>
				{/if}
			</span>
		{/if}
	</div>

	{#if member.role === 'witness'}
		<p class="text-xs text-muted-foreground">
			Stores no files. It votes on which node holds the lease, so one lost node does not stop writes.
		</p>
	{:else}
		<div class="space-y-1.5">
			{#each disks as disk (disk.id)}
				<div class="grid items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(0,12rem)_1fr]">
					<div class="flex min-w-0 items-center gap-1.5">
						<HardDriveIcon class="size-3 shrink-0 text-muted-foreground" />
						<span class="truncate text-xs font-medium">{disk.name}</span>
						<Badge variant={tierTone[disk.tier]}>{disk.tier}</Badge>
					</div>
					<UsageBar sizeBytes={disk.sizeBytes} freeBytes={disk.freeBytes} />
					{#if disk.draining}
						<p class="text-xs text-warning sm:col-start-2">
							{#if !disk.drain}
								Leaving the pool: its files move to {member.nodeName}'s other disks once the daemon restarts.
							{:else if disk.drain.done}
								Drained. It leaves the pool at the next restart.
							{:else}
								Draining: {disk.drain.remainingEntries.toLocaleString('en-GB')}
								{disk.drain.remainingEntries === 1 ? 'entry' : 'entries'}
								({formatBytes(disk.drain.remainingBytes)}) left.
								{#if disk.drain.blocked.length}
									Waiting on {disk.drain.blocked.slice(0, 3).join('; ')}{disk.drain.blocked.length > 3 ? '…' : ''}.
								{/if}
							{/if}
						</p>
					{/if}
				</div>
			{:else}
				<p class="text-xs text-muted-foreground">No disks.</p>
			{/each}
		</div>
	{/if}

	<!-- The daemon's last report. -->
	{#if !status}
		<p class="text-xs text-muted-foreground">
			No report from {member.nodeName} yet. It starts the pool at its next heartbeat.
		</p>
	{:else}
		<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
			<Badge variant={daemonStateTone[status.state]}>{status.state}</Badge>
			{#if status.role}<span>Daemon: <span class="text-foreground">{status.role}</span></span>{/if}
			{#if status.epoch !== null}<span>Epoch <span class="font-mono text-foreground">{status.epoch}</span></span>{/if}
			{#if status.passthrough !== null}<span>Passthrough {status.passthrough ? 'on' : 'off'}</span>{/if}
			{#if status.openFiles !== null}<span>{status.openFiles.toLocaleString('en-GB')} open files</span>{/if}
			{#if status.trackedFiles !== null}<span>{status.trackedFiles.toLocaleString('en-GB')} files</span>{/if}
			{#if status.version}<span>yoal-pool {status.version}</span>{/if}
			{#if member.role !== 'witness'}<span>{status.mounted ? 'Mounted' : 'Not mounted'}</span>{/if}
			<span class={stale ? 'flex items-center gap-1 text-warning' : ''}>
				{#if stale}<TriangleAlertIcon class="size-3" />{/if}Reported {formatRelative(member.statusAt)}
			</span>
		</div>

		{#if status.role === 'primary' && status.replicas.length > 0}
			<ul class="space-y-0.5 text-xs text-muted-foreground">
				{#each status.replicas as replica (replica.nodeId)}
					<li>
						{nodeName(replica.nodeId)}:
						{#if replica.behindOps === 0}
							in step
						{:else}
							<span class="font-mono text-foreground">{replica.behindOps.toLocaleString('en-GB')}</span>
							operations behind
						{/if}
						{#if replica.durableOps !== null && replica.durableOps < replica.ackedOps}
							<span title="Applied but not yet flushed to its disks; a crash there replays them">
								({(replica.ackedOps - replica.durableOps).toLocaleString('en-GB')} not yet on disk)
							</span>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
		{#if status.degraded.length > 0}
			<p class="flex items-start gap-1 text-xs text-warning">
				<TriangleAlertIcon class="mt-0.5 size-3 shrink-0" />{degradedText}
			</p>
		{/if}
		{#if status.resync}
			{@const resync = status.resync}
			<p class="flex items-center gap-1 text-xs text-info">
				<RefreshCwIcon class="size-3 shrink-0 animate-spin [animation-duration:3s]" />
				<span>
					<span class="font-medium">Rebuilding from primary.</span>
					{#if resync.entriesRemaining !== null}
						{resync.entriesRemaining.toLocaleString('en-GB')}
						{resync.entriesRemaining === 1 ? 'entry' : 'entries'}
						{#if resync.bytesRemaining !== null}({formatBytes(resync.bytesRemaining)}){/if} left.
					{:else}
						{resync.entriesDone.toLocaleString('en-GB')} entries ({formatBytes(resync.bytesDone)}) copied so far.
					{/if}
					Its copy is incomplete until this finishes.
				</span>
			</p>
		{/if}
		{#if status.role === 'replica' || status.following}
			<p class="text-xs text-muted-foreground">
				{#if status.following}Follows {nodeName(status.following)}.{/if}
				{#if status.behindOps !== null}
					{status.behindOps === 0
						? 'In step.'
						: `${status.behindOps.toLocaleString('en-GB')} operations behind.`}
				{/if}
				{#if status.lastHeardAt}Last heard from the primary {formatRelative(status.lastHeardAt)}.{/if}
			</p>
		{/if}
		{#if status.role === 'fenced'}
			<p class="text-xs text-warning">
				Fenced: it could not renew its lease, so it refuses writes until a majority agrees again.
			</p>
		{/if}

		{#if status.mover}
			<p class="text-xs text-muted-foreground">
				Mover: {moverText}{#if status.mover.failed > 0}, <span class="text-destructive"
						>{status.mover.failed.toLocaleString('en-GB')} failed</span
					>{/if}.
				{#if status.mover.lastRunAt}Last run {formatRelative(status.mover.lastRunAt)}.{/if}
			</p>
			{#if status.mover.lastError}
				<p class="text-xs text-destructive">Mover: {status.mover.lastError}</p>
			{/if}
		{/if}

		{#if status.error}<p class="text-xs break-words text-destructive">{status.error}</p>{/if}
	{/if}
</div>
