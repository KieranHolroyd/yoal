<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import type { DirectUploadHostStatus, DirectUploadsView } from '@yoal/contracts';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';

	/**
	 * Direct uploads (docs/EDGE.md, D521): DNS-only hosts for the services that take large request
	 * bodies, so Cloudflare's 100 MB cap does not apply to them.
	 */
	let { view, error }: { view: DirectUploadsView; error: string | null } = $props();

	let registry = $state(untrack(() => view.services.registry));
	let storage = $state(untrack(() => view.services.storage));
	let uploads = $state(untrack(() => view.services.uploads));
	let pending = $state(false);

	const changed = $derived(
		registry !== view.services.registry || storage !== view.services.storage || uploads !== view.services.uploads
	);
	const anyOn = $derived(view.services.registry || view.services.storage || view.services.uploads);

	const label: Record<DirectUploadHostStatus, string> = {
		direct: 'Direct',
		proxied: 'Proxied',
		missing: 'No record',
		conflict: 'Conflict',
		error: 'Failed',
		pending: 'Checking'
	};
	const variant = (status: DirectUploadHostStatus) =>
		status === 'direct' ? 'success' : status === 'pending' ? 'neutral' : status === 'error' ? 'destructive' : 'warning';

	const submit = () => {
		pending = true;
		return async ({ update }: { update: (options?: { reset?: boolean }) => Promise<void> }) => {
			await update({ reset: false });
			pending = false;
		};
	};
</script>

<Card.Root>
	<Card.Header>
		<Card.Title>Direct uploads</Card.Title>
		<Card.Description>
			Cloudflare’s proxy refuses uploads over 100 MB on its Free and Pro plans. Services turned on here
			get their own DNS-only address, so uploads go straight to this install. Everything else stays
			proxied.
		</Card.Description>
	</Card.Header>
	<Card.Content class="space-y-5">
		<form method="POST" action="?/direct" class="space-y-4" use:enhance={submit}>
			<label class="flex items-start gap-3 text-sm">
				<Switch bind:checked={registry} disabled={pending} />
				<input type="hidden" name="registry" value={registry ? '1' : ''} />
				<span
					>Container registry<span class="block text-xs text-muted-foreground"
						>Image layers pushed with Docker or Podman.</span
					></span
				>
			</label>
			<label class="flex items-start gap-3 text-sm">
				<Switch bind:checked={storage} disabled={pending} />
				<input type="hidden" name="storage" value={storage ? '1' : ''} />
				<span
					>Public object storage<span class="block text-xs text-muted-foreground"
						>Every public S3 endpoint, including ones made public later.</span
					></span
				>
			</label>
			<label class="flex items-start gap-3 text-sm">
				<Switch bind:checked={uploads} disabled={pending} />
				<input type="hidden" name="uploads" value={uploads ? '1' : ''} />
				<span
					>Deploys, builds and backups<span class="block text-xs text-muted-foreground"
						>Archives sent to this server’s own storage, through <span class="font-mono"
							>{view.uploadHost}</span
						>. Uploads to R2 or S3 already skip Cloudflare’s proxy.</span
					></span
				>
			</label>
			<p class="text-xs text-muted-foreground">
				A DNS-only record publishes this server’s IP address, and these addresses lose Cloudflare’s DDoS
				protection. If your firewall only admits Cloudflare, open port 443 first.
				{#if !view.automatic}
					No Cloudflare token is saved, so you add the records yourself; Yoal checks them.
				{/if}
			</p>
			{#if error}
				<Alert.Root variant="destructive">
					<CircleAlertIcon />
					<Alert.Description>{error}</Alert.Description>
				</Alert.Root>
			{/if}
			<div class="flex flex-wrap gap-2">
				<Button type="submit" disabled={pending || !changed}>{#if pending}<Spinner />{/if}Save</Button>
				{#if anyOn}
					<Button type="submit" variant="outline" formaction="?/directRefresh" disabled={pending || changed}
						>Check records</Button
					>
				{/if}
			</div>
		</form>

		{#if view.hosts.length > 0}
			<ul class="divide-y rounded-lg border text-sm">
				{#each view.hosts as host (host.host)}
					<li class="flex items-start justify-between gap-3 p-3">
						<div class="min-w-0">
							<p class="font-mono break-all">{host.host}</p>
							{#if host.detail}<p class="text-muted-foreground">{host.detail}</p>{/if}
							{#if host.service === 'uploads' && host.status === 'direct' && view.uploadsBlocked}
								<p class="text-muted-foreground">
									Not used yet: {view.uploadsBlocked}
								</p>
							{/if}
						</div>
						<Badge variant={variant(host.status)}>{label[host.status]}</Badge>
					</li>
				{/each}
			</ul>
		{:else if anyOn}
			<p class="text-sm text-muted-foreground">
				Nothing needs a record yet. One is added when the registry is turned on or a storage instance is
				made public.
			</p>
		{/if}
	</Card.Content>
</Card.Root>
