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
		refreshing,
		onrefresh
	}: { rows: readonly CheckRow[]; refreshing: boolean; onrefresh: () => void } = $props();

	const failing = $derived(rows.filter((row) => row.check.status !== 'pass'));
	const passing = $derived(rows.filter((row) => row.check.status === 'pass'));
</script>

<div class="space-y-4">
	<p class="text-sm text-muted-foreground">
		High availability needs one S3-compatible bucket that lives on none of your machines, such as
		Cloudflare R2, AWS S3, Backblaze B2, Azure Blob or Google Cloud Storage. Yoal uses it for two
		things: to
		<span class="font-medium text-foreground">break ties</span> when machines cannot see each other, so
		two of them never both take charge, and to hold the release files and images every machine needs.
	</p>

	{#if failing.length === 0}
		<p class="flex items-center gap-2 text-sm">
			<CircleCheckIcon class="size-4 text-success" aria-hidden="true" />
			{passing[0]?.check.evidence[0] ?? 'The store is outside the machines and can break ties.'}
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
