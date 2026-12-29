<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import CloudIcon from '@lucide/svelte/icons/cloud';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import RadioTowerIcon from '@lucide/svelte/icons/radio-tower';
	import WebhookIcon from '@lucide/svelte/icons/webhook';
	import type { PlatformConfigStatus, PlatformObjectStoreKind } from '@yoal/contracts';
	import type { SteeringSettingsView } from '@yoal/core';
	import { notify } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import ConfigProgress from '../ConfigProgress.svelte';

	/**
	 * System → High availability → Store and steering. The platform object store lives in
	 * yoal.env and is switched through the root helper (test, optional copy, restart, revert); the
	 * steering drivers' settings live in the database, so they reach every control plane with it.
	 */
	let {
		store,
		steering,
		nodes,
		config,
		canConfigure,
		canEdit
	}: {
		store: { kind: PlatformObjectStoreKind; kinds: PlatformObjectStoreKind[]; values: Record<string, string>; secretsSet: string[]; gcsKeySaved: boolean };
		steering: SteeringSettingsView;
		nodes: Array<{ id: string; name: string }>;
		config: {
			status: (PlatformConfigStatus & { stale: boolean }) | null;
			pending: boolean;
			inFlight: boolean;
			availability: 'local' | 'unmanaged' | 'not-enabled' | 'ready';
			restartPending: boolean;
		};
		/** Platform admin who owns the org: may switch the store (it is in yoal.env). */
		canConfigure: boolean;
		/** `platform:ha`: may change steering. */
		canEdit: boolean;
	} = $props();

	const KIND_LABELS: Record<PlatformObjectStoreKind, string> = {
		local: 'Local disk on this control host',
		r2: 'S3: Cloudflare R2, AWS S3, RustFS, Garage…',
		azure: 'Azure Blob Storage',
		gcs: 'Google Cloud Storage'
	};

	// The form starts from what is saved; a reload after saving re-creates it.
	let kind = $state<PlatformObjectStoreKind>(untrack(() => store.kind));
	let allowPrivate = $state(untrack(() => steering.webhook.allowPrivateNetwork));
	let proxied = $state(untrack(() => steering.dnsFailover.proxied));
	let copy = $state(true);
	let gcsKey = $state('');
	const switching = $derived(kind !== store.kind);
	const storeReady = $derived(config.availability === 'ready' && canConfigure);

	function field(key: string): string {
		return store.values[key] ?? '';
	}
	function secretPlaceholder(key: string): string {
		return store.secretsSet.includes(key) ? 'Leave blank to keep the saved value' : '';
	}

	async function readKeyFile(event: Event) {
		const file = (event.currentTarget as HTMLInputElement).files?.[0];
		if (file) gcsKey = await file.text();
	}

	function source(value: 'dashboard' | 'environment' | 'default'): string {
		return value === 'dashboard' ? 'saved here' : value === 'environment' ? 'from yoal.env' : 'not set';
	}

	const submit = () => async ({ result, update }: { result: Parameters<typeof notify>[0]; update: (options?: { reset?: boolean }) => Promise<void> }) => {
		notify(result);
		await update({ reset: false });
	};
</script>

{#snippet secretBadge(set: boolean)}
	<Badge variant={set ? 'success' : 'outline'}><KeyRoundIcon class="size-3" />{set ? 'set' : 'not set'}</Badge>
{/snippet}

<div class="space-y-6">
	<ConfigProgress
		status={config.status}
		pending={config.pending}
		inFlight={config.inFlight}
		availability={config.availability}
		restartPending={config.restartPending}
		sections={['object-store']}
	/>

	<Panel
		title="Platform object store"
		icon={CloudIcon}
		description="Releases, uploads, database backups and the HA arbiter's lease live here. A local store is lost with this host, so an HA install needs an external one that supports conditional writes."
	>
		<form method="POST" action="?/saveObjectStore" class="space-y-4" use:enhance={submit}>
			<Field.Field>
				<Field.Label for="store-kind">Store</Field.Label>
				<NativeSelect.Root id="store-kind" name="kind" class="w-full" bind:value={kind} disabled={!storeReady}>
					{#each store.kinds as option (option)}
						<NativeSelect.Option value={option}>{KIND_LABELS[option]}{option === store.kind ? ' (in use)' : ''}</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>

			{#if kind === 'r2'}
				<div class="grid gap-4 md:grid-cols-2">
					<Field.Field>
						<Field.Label for="R2_ENDPOINT">Endpoint</Field.Label>
						<Input id="R2_ENDPOINT" name="R2_ENDPOINT" value={field('R2_ENDPOINT')} placeholder="https://s3.eu-west-2.amazonaws.com" disabled={!storeReady} />
						<Field.Description>Empty for Cloudflare R2 (derived from the account ID).</Field.Description>
					</Field.Field>
					<Field.Field>
						<Field.Label for="R2_ACCOUNT_ID">Cloudflare account ID</Field.Label>
						<Input id="R2_ACCOUNT_ID" name="R2_ACCOUNT_ID" value={field('R2_ACCOUNT_ID')} disabled={!storeReady} />
						<Field.Description>R2 only.</Field.Description>
					</Field.Field>
					<Field.Field>
						<Field.Label for="R2_BUCKET">Bucket</Field.Label>
						<Input id="R2_BUCKET" name="R2_BUCKET" value={field('R2_BUCKET')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="R2_REGION">Region</Field.Label>
						<Input id="R2_REGION" name="R2_REGION" value={field('R2_REGION')} placeholder="auto" disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="R2_ACCESS_KEY_ID">Access key ID</Field.Label>
						<Input id="R2_ACCESS_KEY_ID" name="R2_ACCESS_KEY_ID" value={field('R2_ACCESS_KEY_ID')} autocomplete="off" disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="R2_SECRET_ACCESS_KEY" class="flex items-center gap-2">Secret access key {@render secretBadge(store.secretsSet.includes('R2_SECRET_ACCESS_KEY'))}</Field.Label>
						<Input id="R2_SECRET_ACCESS_KEY" name="R2_SECRET_ACCESS_KEY" type="password" autocomplete="off" placeholder={secretPlaceholder('R2_SECRET_ACCESS_KEY')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="R2_PATH_STYLE">Addressing</Field.Label>
						<NativeSelect.Root id="R2_PATH_STYLE" name="R2_PATH_STYLE" class="w-full" value={field('R2_PATH_STYLE')} disabled={!storeReady}>
							<NativeSelect.Option value="">Path-style (default)</NativeSelect.Option>
							<NativeSelect.Option value="1">Path-style</NativeSelect.Option>
							<NativeSelect.Option value="0">Virtual-hosted</NativeSelect.Option>
						</NativeSelect.Root>
					</Field.Field>
				</div>
				<p class="text-xs text-muted-foreground">
					These are the same keys as System → System backups.
				</p>
			{:else if kind === 'azure'}
				<div class="grid gap-4 md:grid-cols-2">
					<Field.Field>
						<Field.Label for="YOAL_AZURE_ACCOUNT">Storage account</Field.Label>
						<Input id="YOAL_AZURE_ACCOUNT" name="YOAL_AZURE_ACCOUNT" value={field('YOAL_AZURE_ACCOUNT')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="YOAL_AZURE_CONTAINER">Container</Field.Label>
						<Input id="YOAL_AZURE_CONTAINER" name="YOAL_AZURE_CONTAINER" value={field('YOAL_AZURE_CONTAINER')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="YOAL_AZURE_ACCOUNT_KEY" class="flex items-center gap-2">Account key {@render secretBadge(store.secretsSet.includes('YOAL_AZURE_ACCOUNT_KEY'))}</Field.Label>
						<Input id="YOAL_AZURE_ACCOUNT_KEY" name="YOAL_AZURE_ACCOUNT_KEY" type="password" autocomplete="off" placeholder={secretPlaceholder('YOAL_AZURE_ACCOUNT_KEY')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="YOAL_AZURE_SAS_TOKEN" class="flex items-center gap-2">Or a SAS token {@render secretBadge(store.secretsSet.includes('YOAL_AZURE_SAS_TOKEN'))}</Field.Label>
						<Input id="YOAL_AZURE_SAS_TOKEN" name="YOAL_AZURE_SAS_TOKEN" type="password" autocomplete="off" placeholder={secretPlaceholder('YOAL_AZURE_SAS_TOKEN')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field class="md:col-span-2">
						<Field.Label for="YOAL_AZURE_ENDPOINT">Endpoint</Field.Label>
						<Input id="YOAL_AZURE_ENDPOINT" name="YOAL_AZURE_ENDPOINT" value={field('YOAL_AZURE_ENDPOINT')} placeholder="https://<account>.blob.core.windows.net" disabled={!storeReady} />
					</Field.Field>
				</div>
			{:else if kind === 'gcs'}
				<div class="grid gap-4 md:grid-cols-2">
					<Field.Field>
						<Field.Label for="YOAL_GCS_BUCKET">Bucket</Field.Label>
						<Input id="YOAL_GCS_BUCKET" name="YOAL_GCS_BUCKET" value={field('YOAL_GCS_BUCKET')} disabled={!storeReady} />
					</Field.Field>
					<Field.Field>
						<Field.Label for="YOAL_GCS_ENDPOINT">Endpoint</Field.Label>
						<Input id="YOAL_GCS_ENDPOINT" name="YOAL_GCS_ENDPOINT" value={field('YOAL_GCS_ENDPOINT')} placeholder="https://storage.googleapis.com" disabled={!storeReady} />
					</Field.Field>
					<Field.Field class="md:col-span-2">
						<Field.Label for="gcs-key" class="flex items-center gap-2">Service-account key {@render secretBadge(store.gcsKeySaved)}</Field.Label>
						<input id="gcs-key" type="file" accept="application/json,.json" class="text-sm" onchange={readKeyFile} disabled={!storeReady} />
						<input type="hidden" name="gcsCredentials" value={gcsKey} />
						<Field.Description>{gcsKey ? 'A new key file is ready to save.' : store.gcsKeySaved ? 'Leave empty to keep the saved key file.' : 'The JSON key file Google Cloud downloaded.'}</Field.Description>
					</Field.Field>
				</div>
			{/if}

			{#if switching || kind !== 'local'}
				<label class="flex items-start gap-3 text-sm">
					<Switch bind:checked={copy} disabled={!storeReady} />
					<span>
						Copy every object of the current store into this one first
						<span class="block text-xs text-muted-foreground">
							Releases, uploads and backups keep working after the switch. Objects already there at the same size are skipped, so this is safe to run again. The old store is never changed.
						</span>
					</span>
				</label>
				<input type="hidden" name="copy" value={copy ? '1' : ''} />
			{/if}

			<div class="flex items-center justify-between gap-3">
				<p class="text-xs text-muted-foreground">
					{#if !canConfigure}Only a platform admin who owns this org can switch the store.{:else if config.availability !== 'ready'}Dashboard settings are not available on this host.{:else}The new store is tested first (put, list, delete and conditional writes); nothing changes if it fails.{/if}
				</p>
				<Button type="submit" disabled={!storeReady || config.inFlight}>{switching ? `Switch to ${kind}` : 'Save'}</Button>
			</div>
		</form>
	</Panel>

	<Panel
		title="Floating address (VIP)"
		icon={RadioTowerIcon}
		description="For the vip steering driver: one IP address that keepalived moves between ingress nodes on the same network."
	>
		{#snippet actions()}<Badge variant="outline">{source(steering.vip.source)}</Badge>{/snippet}
		<form method="POST" action="?/saveVip" class="grid gap-4 md:grid-cols-3" use:enhance={submit}>
			<Field.Field>
				<Field.Label for="vip-address">Address</Field.Label>
				<Input id="vip-address" name="address" value={steering.vip.address ?? ''} placeholder="192.0.2.100/24" disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="vip-interface">Interface</Field.Label>
				<Input id="vip-interface" name="interface" value={steering.vip.interface} disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="vip-router">VRRP router id</Field.Label>
				<Input id="vip-router" name="routerId" inputmode="numeric" value={String(steering.vip.routerId)} disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="vip-advert">Advert interval (s)</Field.Label>
				<Input id="vip-advert" name="advertInterval" inputmode="numeric" value={String(steering.vip.advertInterval)} disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="vip-pass" class="flex items-center gap-2">VRRP password {@render secretBadge(steering.vip.passwordSet)}</Field.Label>
				<Input id="vip-pass" name="authPass" type="password" autocomplete="off" maxlength={8} placeholder={steering.vip.passwordSet ? 'Leave blank to keep it' : 'Up to 8 characters'} disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="vip-preferred">Preferred node</Field.Label>
				<NativeSelect.Root id="vip-preferred" name="preferredNodeId" class="w-full" value={steering.vip.preferredNodeId ?? ''} disabled={!canEdit}>
					<NativeSelect.Option value="">None</NativeSelect.Option>
					{#each nodes as node (node.id)}<NativeSelect.Option value={node.id}>{node.name}</NativeSelect.Option>{/each}
				</NativeSelect.Root>
			</Field.Field>
			<div class="flex justify-end gap-2 md:col-span-3">
				{#if steering.vip.source === 'dashboard'}
					<Button
						variant="ghost"
						type="button"
						disabled={!canEdit}
						onclick={() => askConfirm({ title: 'Remove the saved floating address?', description: 'The vip driver falls back to YOAL_VIP_* in yoal.env, if any, or reports that it is not configured.', confirmLabel: 'Remove', action: '?/clearSteering', fields: { driver: 'vip' } })}
						>Remove</Button
					>
				{/if}
				<Button type="submit" disabled={!canEdit}>Save</Button>
			</div>
		</form>
	</Panel>

	<Panel
		title="Steering webhook"
		icon={WebhookIcon}
		description="For the webhook steering driver: Yoal POSTs the ingress set your load balancer or DNS should serve, signed with an HMAC secret."
	>
		{#snippet actions()}<Badge variant="outline">{source(steering.webhook.source)}</Badge>{/snippet}
		<form method="POST" action="?/saveWebhook" class="grid gap-4 md:grid-cols-2" use:enhance={submit}>
			<Field.Field>
				<Field.Label for="hook-url">URL</Field.Label>
				<Input id="hook-url" name="url" value={steering.webhook.url ?? ''} placeholder="https://ops.example.com/yoal" disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="hook-secret" class="flex items-center gap-2">HMAC secret {@render secretBadge(steering.webhook.secretSet)}</Field.Label>
				<Input id="hook-secret" name="secret" type="password" autocomplete="off" placeholder={steering.webhook.secretSet ? 'Leave blank to keep it' : 'At least 16 characters'} disabled={!canEdit} />
			</Field.Field>
			<Field.Field>
				<Field.Label for="hook-hosts">Allowed hosts</Field.Label>
				<Textarea id="hook-hosts" name="allowHosts" rows={2} value={steering.webhook.allowHosts.join('\n')} placeholder="ops.example.com" disabled={!canEdit} />
				<Field.Description>One per line. Redirects to other hosts are refused.</Field.Description>
			</Field.Field>
			<label class="flex items-start gap-3 text-sm">
				<Switch bind:checked={allowPrivate} disabled={!canEdit} />
				<input type="hidden" name="allowPrivateNetwork" value={allowPrivate ? '1' : ''} />
				<span>Allow a private-network receiver<span class="block text-xs text-muted-foreground">Off refuses RFC 1918 and loopback addresses, so a typo cannot point at an internal service.</span></span>
			</label>
			<div class="flex justify-end gap-2 md:col-span-2">
				{#if steering.webhook.source === 'dashboard'}
					<Button
						variant="ghost"
						type="button"
						disabled={!canEdit}
						onclick={() => askConfirm({ title: 'Remove the saved steering webhook?', description: 'The webhook driver falls back to YOAL_STEERING_WEBHOOK_* in yoal.env, if any.', confirmLabel: 'Remove', action: '?/clearSteering', fields: { driver: 'webhook' } })}
						>Remove</Button
					>
				{/if}
				<Button type="submit" disabled={!canEdit}>Save</Button>
			</div>
		</form>
	</Panel>

	<Panel
		title="DNS failover records"
		icon={GlobeIcon}
		description="For the dns-failover steering driver: the TTL of the records it writes in Cloudflare, and whether they go through Cloudflare's proxy."
	>
		{#snippet actions()}<Badge variant="outline">{source(steering.dnsFailover.source)}</Badge>{/snippet}
		<form method="POST" action="?/saveDnsFailover" class="grid gap-4 md:grid-cols-2" use:enhance={submit}>
			<Field.Field>
				<Field.Label for="dns-ttl">TTL (seconds)</Field.Label>
				<Input id="dns-ttl" name="ttlSeconds" inputmode="numeric" value={String(steering.dnsFailover.ttlSeconds)} disabled={!canEdit} />
				<Field.Description>60–3600. Shorter moves clients faster after a failover.</Field.Description>
			</Field.Field>
			<label class="flex items-start gap-3 text-sm">
				<Switch bind:checked={proxied} disabled={!canEdit} />
				<input type="hidden" name="proxied" value={proxied ? '1' : ''} />
				<span>Proxied through Cloudflare<span class="block text-xs text-muted-foreground">Orange-cloud records answer from Cloudflare's edge and fail over without waiting for TTLs.</span></span>
			</label>
			<div class="flex justify-end gap-2 md:col-span-2">
				<Button type="submit" disabled={!canEdit}>Save</Button>
			</div>
		</form>
	</Panel>
</div>
