<script lang="ts">
	import { untrack } from 'svelte';
	import { resolve } from '$app/paths';
	import PackageIcon from '@lucide/svelte/icons/package';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import ServerIcon from '@lucide/svelte/icons/server';
	import { REGISTRY_MIRROR_UPSTREAMS, formatRetentionRules } from '@yoal/contracts';
	import DetailList from '#lib/components/yoal/DetailList.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import Panel from '../../_lib/Panel.svelte';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';
	import type { PageProps } from './$types';

	const RULES_PLACEHOLDER = 'expire pr-* 14\nkeep release-*';
	const COSIGN_PLACEHOLDER = '-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----';

	let { data }: PageProps = $props();

	let registryOpen = $state(false);
	let s3Mode = $state<'disk' | 'managed' | 'external' | 'platform'>(
		untrack(() => data.registry.s3?.mode ?? 'disk')
	);
</script>

<SettingsHeader id="platform-registry" />

<Panel
	title="Registry"
	icon={ServerIcon}
	description="An OCI registry Yoal runs for this install. Push with your Yoal API key; deploys pin the digest."
>
	{#snippet actions()}
		<Button size="sm" variant="outline" onclick={() => (registryOpen = true)}>
			<PencilIcon />{data.registry.enabled ? 'Change' : 'Turn on'}
		</Button>
	{/snippet}

	{#if data.registry.enabled}
		<DetailList>
			<dt>Host</dt>
			<dd class="font-mono text-xs">{data.registry.host}</dd>
			<dt>Status</dt>
			<dd><StatusBadge status={data.registry.status} /></dd>
			<dt>Node</dt>
			<dd class="font-mono text-xs">{data.registry.node?.name ?? '—'}</dd>
			<dt>Engine</dt>
			<dd class="font-mono text-xs">{data.registry.engine} {data.registry.version}</dd>
			<dt>Retention</dt>
			<dd class="text-sm">
				newest {data.registry.keepTags} tags per repository{data.registry.keepDays
					? `, and tags younger than ${data.registry.keepDays} days`
					: ''}{data.registry.retentionRules.length
					? `, ${data.registry.retentionRules.length} tag ${data.registry.retentionRules.length === 1 ? 'rule' : 'rules'}`
					: ''}, plus every deployed digest. Repositories can override this; preview a prune on a
				repository's page.
				<a href={resolve('/(dashboard)/settings/maintenance')} class="underline underline-offset-4"
					>Prune old tags</a
				>
			</dd>
			<dt>Mirrors</dt>
			<dd class="font-mono text-xs">
				{data.registry.mirrors.length > 0 ? data.registry.mirrors.join(', ') : '—'}
			</dd>
			<dt>Signatures</dt>
			<dd class="text-sm">
				{data.registry.signatures}
				<span class="text-muted-foreground">
					· {data.registry.cosignKeys} cosign {data.registry.cosignKeys === 1 ? 'key' : 'keys'}{data
						.registry.cosignKeysPending
						? ' · uploading…'
						: ''}
				</span>
			</dd>
			<dt>CVE scanning</dt>
			<dd class="text-sm">{data.registry.cveScanning ? 'On (Trivy)' : 'Off'}</dd>
			<dt>Storage</dt>
			<dd class="font-mono text-xs">
				{data.registry.s3
					? data.registry.s3.mode === 'managed'
						? `Yoal storage ${data.registry.s3.storage?.name ?? '…'} · bucket ${data.registry.s3.bucket}`
						: data.registry.s3.mode === 'platform'
							? `Platform object store · bucket ${data.registry.s3.bucket}`
							: `s3 ${data.registry.s3.bucket}@${data.registry.s3.endpoint}`
					: "node's disk"}
			</dd>
		</DetailList>
		<div
			class="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-md bg-muted/50 p-3 text-sm"
		>
			<span class="text-muted-foreground"
				>Repositories, tags, deploy on push and GitHub Actions logins are on the Container images
				page.</span
			>
			<Button size="sm" variant="outline" href={resolve('/(dashboard)/registry')}>
				<PackageIcon />Open container images
			</Button>
		</div>
	{:else}
		<p class="text-sm text-muted-foreground">
			Off. Turn it on and choose the node that stores images (prefer one with a large disk).
		</p>
	{/if}
</Panel>

<FormDialog
	bind:open={registryOpen}
	icon={ServerIcon}
	title="Image registry"
	description="zot runs on the chosen node; its host must point at your ingress. Behind Cloudflare, turn on Direct uploads in System → Web address & HTTPS so large layers are not refused."
	action="?/registry"
	submitLabel="Save"
>
	<Field.Group>
		<Field.Field orientation="horizontal">
			<Checkbox id="registry-enabled" name="enabled" checked={data.registry.enabled} />
			<Field.Content>
				<Field.Label for="registry-enabled">Run the registry</Field.Label>
				<Field.Description>Turning it off stops zot; its data stays on the node.</Field.Description>
			</Field.Content>
		</Field.Field>
		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="registry-node">Node</Field.Label>
				<NativeSelect.Root id="registry-node" name="node" value={data.registry.node?.id ?? ''}>
					<NativeSelect.Option value="">Choose a node</NativeSelect.Option>
					{#each data.nodes as node (node.id)}
						<NativeSelect.Option value={node.id}>{node.name} ({node.status})</NativeSelect.Option>
					{/each}
				</NativeSelect.Root>
			</Field.Field>
			<Field.Field>
				<Field.Label for="registry-keep">Tags kept per repository</Field.Label>
				<Input
					id="registry-keep"
					name="keepTags"
					type="number"
					min={1}
					max={1000}
					value={data.registry.keepTags}
				/>
				<p class="text-xs text-muted-foreground">
					zot's own retention keeps these. A prune in Settings → Clean-up can also remove older tags
					beyond them; deployment pins and images a workload still uses are always kept.
				</p>
			</Field.Field>
			<Field.Field>
				<Field.Label for="registry-keep-days">
					Keep tags younger than (days) <span class="font-normal text-muted-foreground"
						>optional</span
					>
				</Field.Label>
				<Input
					id="registry-keep-days"
					name="keepDays"
					type="number"
					min={1}
					max={3650}
					value={data.registry.keepDays ?? ''}
					placeholder="platform policy"
				/>
				<p class="text-xs text-muted-foreground">
					Blank uses the platform's registry retention policy for prunes, and zot keeps by count
					only.
				</p>
			</Field.Field>
			<Field.Field class="sm:col-span-2">
				<Field.Label for="registry-rules">
					Tag rules <span class="font-normal text-muted-foreground">optional</span>
				</Field.Label>
				<Textarea
					id="registry-rules"
					name="retentionRules"
					rows={3}
					value={formatRetentionRules(data.registry.retentionRules)}
					placeholder={RULES_PLACEHOLDER}
					spellcheck="false"
					class="font-mono text-xs"
				/>
				<p class="text-xs text-muted-foreground">
					One per line, first match wins. <code>expire pr-* 14</code> deletes matching tags older
					than 14 days even among the newest; <code>keep release-*</code> keeps them (add days to keep
					them that long). Deployed digests are never deleted.
				</p>
			</Field.Field>
			<Field.Field class="sm:col-span-2">
				<Field.Label for="registry-host">Host</Field.Label>
				<Input
					id="registry-host"
					name="host"
					value={data.registry.host}
					spellcheck="false"
					autocapitalize="off"
					class="font-mono text-sm"
				/>
				<Field.Description
					>Defaults to registry.&lt;content domain&gt;, covered by its wildcard certificate.</Field.Description
				>
			</Field.Field>
		</div>
		<Field.Set>
			<Field.Legend variant="label">Pull-through mirrors</Field.Legend>
			<Field.Description
				>Nodes pull these upstreams through the registry, cached under
				&lt;host&gt;/&lt;upstream&gt;/….</Field.Description
			>
			<div class="flex flex-wrap gap-4">
				{#each REGISTRY_MIRROR_UPSTREAMS as upstream (upstream)}
					<Field.Field orientation="horizontal" class="w-auto">
						<Checkbox
							id="registry-mirror-{upstream}"
							name="mirrors"
							value={upstream}
							checked={data.registry.mirrors.includes(upstream)}
						/>
						<Field.Label for="registry-mirror-{upstream}" class="font-mono text-xs"
							>{upstream}</Field.Label
						>
					</Field.Field>
				{/each}
			</div>
		</Field.Set>
		<div class="grid gap-4 sm:grid-cols-2">
			<Field.Field>
				<Field.Label for="registry-signatures">Signature policy</Field.Label>
				<NativeSelect.Root
					id="registry-signatures"
					name="signatures"
					value={data.registry.signatures}
				>
					<NativeSelect.Option value="off">Off</NativeSelect.Option>
					<NativeSelect.Option value="warn">Warn on unsigned images</NativeSelect.Option>
					<NativeSelect.Option value="enforce">Refuse unsigned images</NativeSelect.Option>
				</NativeSelect.Root>
				<Field.Description
					>Checked when a deploy uses an image from this registry.</Field.Description
				>
			</Field.Field>
			<Field.Field orientation="horizontal" class="self-start sm:pt-6">
				<Checkbox id="registry-cve" name="cveScanning" checked={data.registry.cveScanning} />
				<Field.Content>
					<Field.Label for="registry-cve">Scan for CVEs</Field.Label>
					<Field.Description>Trivy; needs the node's disk, not S3.</Field.Description>
				</Field.Content>
			</Field.Field>
			<Field.Field class="sm:col-span-2">
				<Field.Label for="registry-cosign">Cosign public keys</Field.Label>
				<Textarea
					id="registry-cosign"
					name="cosignKeys"
					rows={4}
					spellcheck="false"
					placeholder={COSIGN_PLACEHOLDER}
					class="font-mono text-xs"
				/>
				<Field.Description>
					{data.registry.cosignKeys} trusted now. Paste cosign.pub keys separated by a blank line to replace
					them; leave empty to keep them.
				</Field.Description>
			</Field.Field>
		</div>
		<Field.Set>
			<Field.Legend variant="label">Storage</Field.Legend>
			<Field.Description>
				{#if data.registry.s3}
					{data.registry.s3.mode === 'managed'
						? `Blobs are in bucket ${data.registry.s3.bucket} on ${data.registry.s3.storage?.name ?? 'a Yoal storage instance'}.`
						: data.registry.s3.mode === 'platform'
							? `Blobs are in the platform object store, bucket ${data.registry.s3.bucket}. They survive this node.`
							: `Blobs are in s3 ${data.registry.s3.bucket}@${data.registry.s3.endpoint}.`}
				{:else}
					Blobs are on the node's disk.
				{/if}
				Existing data is not migrated either way.
			</Field.Description>
			<Field.Field>
				<Field.Label for="registry-s3-mode">Where blobs live</Field.Label>
				<NativeSelect.Root id="registry-s3-mode" name="s3Mode" bind:value={s3Mode}>
					<NativeSelect.Option value="disk">The node's disk</NativeSelect.Option>
					<NativeSelect.Option value="managed">Yoal object storage (automatic)</NativeSelect.Option>
					<NativeSelect.Option value="external">Another S3 endpoint</NativeSelect.Option>
					<NativeSelect.Option value="platform">The platform object store</NativeSelect.Option>
				</NativeSelect.Root>
				<Field.Description>
					Yoal object storage creates a RustFS instance on the registry node when needed, a bucket,
					and a key that can reach only that bucket. The platform object store is the external store
					in <code>yoal.env</code>; the registry then survives losing its node.
				</Field.Description>
			</Field.Field>
			{#if s3Mode === 'platform'}
				<div class="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
					Blobs go to the bucket named by <code>R2_BUCKET</code> (or the S3 platform store's
					bucket), under <code>/zot</code>. The platform credential stays in
					<code>yoal.env</code>; Yoal never copies it into registry settings.
				</div>
			{:else if s3Mode === 'managed'}
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field>
						<Field.Label for="registry-s3-storage">Storage instance</Field.Label>
						<NativeSelect.Root
							id="registry-s3-storage"
							name="s3Storage"
							value={data.registry.s3?.storage?.id ?? ''}
						>
							<NativeSelect.Option value="">Create a dedicated one</NativeSelect.Option>
							{#each data.storage as instance (instance.id)}
								<NativeSelect.Option value={instance.id}>
									{instance.name}{instance.nodeName ? ` (${instance.nodeName})` : ''}
								</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
						<Field.Description
							>A private instance must run on the registry node; Yoal creates the bucket and key.</Field.Description
						>
					</Field.Field>
					<Field.Field>
						<Field.Label for="registry-s3-managed-bucket">Bucket</Field.Label>
						<Input
							id="registry-s3-managed-bucket"
							name="s3Bucket"
							value={data.registry.s3?.mode === 'managed' ? data.registry.s3.bucket : 'registry'}
							autocapitalize="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
						<Field.Description>Created if it does not exist. Path-style, private.</Field.Description
						>
					</Field.Field>
				</div>
			{:else if s3Mode === 'external'}
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field class="sm:col-span-2">
						<Field.Label for="registry-s3-endpoint">S3 endpoint</Field.Label>
						<Input
							id="registry-s3-endpoint"
							name="s3Endpoint"
							type="url"
							placeholder="https://s3.example.com"
							autocapitalize="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="registry-s3-bucket">Bucket</Field.Label>
						<Input
							id="registry-s3-bucket"
							name="s3Bucket"
							autocapitalize="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="registry-s3-region">Region</Field.Label>
						<Input
							id="registry-s3-region"
							name="s3Region"
							placeholder="us-east-1"
							autocapitalize="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="registry-s3-key">Access key ID</Field.Label>
						<Input
							id="registry-s3-key"
							name="s3AccessKeyId"
							autocomplete="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="registry-s3-secret">Secret access key</Field.Label>
						<Input
							id="registry-s3-secret"
							name="s3SecretAccessKey"
							type="password"
							autocomplete="new-password"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field class="sm:col-span-2">
						<Field.Label for="registry-s3-cache">Cache URL</Field.Label>
						<Input
							id="registry-s3-cache"
							name="s3CacheUrl"
							placeholder="redis://:password@valkey.internal:6379"
							autocapitalize="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
						<Field.Description
							>Optional. Omit for a single replica (zot keeps its dedupe cache on the node); a
							redis:// URL is only needed when several replicas share the bucket.</Field.Description
						>
					</Field.Field>
				</div>
			{:else}
				<Field.Description>
					Existing bucket data is left in place. Switch back to keep serving the same images.
				</Field.Description>
			{/if}
		</Field.Set>
	</Field.Group>
</FormDialog>
