<script lang="ts">
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import { resolve } from '$app/paths';
	import { Button } from '#lib/components/ui/button/index.js';
	import CheckIssues from './_CheckIssues.svelte';
	import type { CheckRow } from './_lib/ha-setup.js';

	/**
	 * The setup's Shared storage step: one object store that is on none of the machines. It is the
	 * arbiter (the tie-breaker between machines that cannot see each other) and holds what every
	 * machine needs. It is set in `yoal.env`, not from the dashboard, so this step explains it and
	 * shows the server's own findings and fixes. It comes before Turn on because the control-plane
	 * standby feature needs it to exist first.
	 */
	let {
		rows,
		needsArbiter = false,
		refreshing,
		onrefresh
	}: {
		rows: readonly CheckRow[];
		needsArbiter?: boolean;
		refreshing: boolean;
		onrefresh: () => void;
	} = $props();

	const failing = $derived(rows.filter((row) => row.blocks));
	const passing = $derived(rows.filter((row) => row.check.status === 'pass'));
</script>

<div class="space-y-4">
	<p class="text-sm text-muted-foreground">
		{#if needsArbiter}
			Control-plane warm standby needs an off-node S3-compatible, Azure Blob or GCS store that
			supports <span class="font-medium text-foreground">conditional writes</span> (the arbiter) to
			break ties cleanly so two control planes never both take charge.
		{:else}
			Workloads HA needs an off-node object store (Cloudflare R2, AWS S3, Backblaze B2, Azure Blob
			or GCS) for releases, registry images and backups so losing one machine loses no artifact.
			Conditional-write arbitration is only required if you also enable Control Plane Warm Standby
			or automatic database failover.
		{/if}
	</p>

	{#if failing.length === 0}
		<p class="flex items-center gap-2 text-sm">
			<CircleCheckIcon class="size-4 text-success" aria-hidden="true" />
			{passing[0]?.check.evidence[0] ??
				(needsArbiter
					? 'The store is outside the machines and can break ties.'
					: 'The off-node object store is ready for workloads and backups.')}
		</p>
	{:else}
		<CheckIssues rows={failing} />
		<div class="rounded-md border bg-muted/30 px-3 py-2.5 text-xs text-muted-foreground">
			<p class="font-medium text-foreground">Where this is set</p>
			<p class="mt-1">
				The store is chosen in <code class="font-mono">/etc/yoal/yoal.env</code> on the
				control-plane host (<code class="font-mono">YOAL_OBJECT_STORE</code> and its keys), then
				<code class="font-mono">systemctl restart yoal-control-plane</code>. It cannot be changed
				from the dashboard, because the keys are read before anything else starts. A new install
				sets it with
				<code class="font-mono">install.sh --profile ha --object-store …</code>.
				<a
					class="underline underline-offset-4"
					href={resolve('/(dashboard)/docs/[...slug]', { slug: 'self-hosting/configuration' })}
					>Every key is in the configuration reference</a
				>.
			</p>
		</div>
	{/if}

	<Button size="sm" variant="outline" disabled={refreshing} onclick={onrefresh}>
		<RefreshCwIcon class={refreshing ? 'animate-spin' : ''} />
		{refreshing ? 'Checking…' : 'Check again'}
	</Button>
</div>
