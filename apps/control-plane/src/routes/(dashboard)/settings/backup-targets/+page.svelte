<script lang="ts">
	import CloudIcon from '@lucide/svelte/icons/cloud';
	import DatabaseBackupIcon from '@lucide/svelte/icons/database-backup';
	import FolderIcon from '@lucide/svelte/icons/folder';
	import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
	import LockIcon from '@lucide/svelte/icons/lock';
	import PlugZapIcon from '@lucide/svelte/icons/plug-zap';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import RouteIcon from '@lucide/svelte/icons/route';
	import {
		backupDefaultServices,
		backupServiceLabels,
		type BackupDefaultService,
		type BackupTargetSource,
		type BackupTargetView
	} from '@yoal/contracts';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Checkbox } from '#lib/components/ui/checkbox/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import * as ToggleGroup from '#lib/components/ui/toggle-group/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { formatDateTime } from '../../_lib/format.js';
	import type { PageProps } from './$types';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';

	let { data }: PageProps = $props();

	let addOpen = $state(false);
	let kind = $state<'local' | 'share' | 's3'>('s3');
	let shareName = $state('');
	const chosenShare = $derived(data.shares.find((share) => share.name === shareName) ?? null);

	/** Targets some service's next backup goes to (`locations.effective`, D255). */
	const inUse = $derived(
		new Set(
			data.locations.effective.map((row) => row.targetId).filter((id): id is string => id !== null)
		)
	);
	const platformTargets = $derived(data.targets.filter((target) => target.orgId === null));

	function defaultFor(service: BackupDefaultService, scope: 'org' | 'platform'): string {
		return (
			data.locations.defaults.find((row) => row.service === service && row.scope === scope)
				?.targetId ?? ''
		);
	}

	function effectiveFor(service: BackupDefaultService) {
		return service === 'all'
			? null
			: (data.locations.effective.find((row) => row.service === service) ?? null);
	}

	const sourceLabels: Record<BackupTargetSource, string> = {
		request: 'named by the request',
		resource: 'chosen by the resource',
		'org-service': 'organisation default for this service',
		'org-default': 'organisation default for every service',
		org: 'oldest organisation target',
		'platform-service': 'platform default for this service',
		'platform-default': 'platform default for every service',
		platform: 'oldest platform target',
		local: 'nothing configured'
	};

	/** PITR needs an object store or a share, and a key that can delete (`serviceProblem` in core). */
	function eligible(service: BackupDefaultService, target: BackupTargetView): boolean {
		return (
			service !== 'pitr' || (target.kind !== 'local' && !target.writeOnly && !target.objectLock)
		);
	}

	let saving = $state<string | null>(null);

	async function saveDefault(
		service: BackupDefaultService,
		scope: 'org' | 'platform',
		target: string
	) {
		saving = `${scope}:${service}`;
		await runAction('?/setDefault', {
			service,
			target,
			platform: scope === 'platform' ? '1' : '0'
		});
		saving = null;
	}

	function openAdd() {
		kind = 's3';
		shareName = data.shares[0]?.name ?? '';
		addOpen = true;
	}

	function location(target: BackupTargetView): string {
		if (target.kind === 'local') return target.path ?? '—';
		if (target.kind === 'share')
			return `${target.share?.name ?? 'share'} · ${target.pathPrefix || '/'}`;
		const where = target.endpoint ?? `AWS ${target.region ?? 'us-east-1'}`;
		const path = [target.bucket, target.pathPrefix].filter(Boolean).join('/');
		return `${where} · ${path}`;
	}

	let testing = $state<string | null>(null);

	async function test(target: BackupTargetView) {
		testing = target.id;
		await runAction('?/test', { id: target.id });
		testing = null;
	}

	function remove(target: BackupTargetView) {
		askConfirm({
			title: `Remove ${target.name}?`,
			description:
				(inUse.has(target.id)
					? 'New backups fall back to the next target in line for each service that uses it. '
					: 'Yoal stops using it. ') +
				'A target that still holds backups, or that a default, database, volume or cluster chose, cannot be removed here: restores and retention read each backup from the target it was written to. Delete those backups first or let them expire, and choose another target where this one is chosen.',
			confirmLabel: 'Remove target',
			tone: 'danger',
			action: '?/remove',
			fields: { id: target.id }
		});
	}
</script>

<svelte:head><title>Backup targets · Settings · Yoal</title></svelte:head>

<SettingsHeader id="backup-targets" />

<div class="space-y-6">
	{#if data.targets.length > 0}
		<Panel
			title="Where backups go"
			icon={RouteIcon}
			description="Choose a target per service. A database, volume or cluster can still pick its own on its page."
			flush
		>
			<Table.Root>
				<Table.Header class="bg-muted/45">
					<Table.Row>
						<Table.Head class="pl-4">Service</Table.Head>
						<Table.Head>Organisation default</Table.Head>
						{#if data.canPlatform}
							<Table.Head class="hidden lg:table-cell">Platform default</Table.Head>
						{/if}
						<Table.Head class="hidden pr-4 md:table-cell">Next backup goes to</Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each backupDefaultServices as service (service)}
						{@const now = effectiveFor(service)}
						<Table.Row>
							<Table.Cell class="pl-4">
								<p class="text-sm font-medium">{backupServiceLabels[service]}</p>
								{#if service === 'all'}
									<p class="text-xs text-muted-foreground">Used when a service has no default</p>
								{:else if service === 'pitr'}
									<p class="text-xs text-muted-foreground">
										Object stores only; applies when PITR is turned on
									</p>
								{/if}
							</Table.Cell>
							<Table.Cell>
								<NativeSelect.Root
									aria-label="Organisation default for {backupServiceLabels[service]}"
									value={defaultFor(service, 'org')}
									disabled={!data.canEdit || saving !== null}
									onchange={(event) =>
										saveDefault(service, 'org', (event.currentTarget as HTMLSelectElement).value)}
									class="min-w-44"
								>
									<NativeSelect.Option value=""
										>{service === 'all'
											? 'No default'
											: 'Follow every-service default'}</NativeSelect.Option
									>
									{#each data.targets.filter( (target) => eligible(service, target) ) as target (target.id)}
										<NativeSelect.Option value={target.id}>
											{target.name}{target.orgId === null ? ' (platform)' : ''}
										</NativeSelect.Option>
									{/each}
								</NativeSelect.Root>
							</Table.Cell>
							{#if data.canPlatform}
								<Table.Cell class="hidden lg:table-cell">
									<NativeSelect.Root
										aria-label="Platform default for {backupServiceLabels[service]}"
										value={defaultFor(service, 'platform')}
										disabled={saving !== null || platformTargets.length === 0}
										onchange={(event) =>
											saveDefault(
												service,
												'platform',
												(event.currentTarget as HTMLSelectElement).value
											)}
										class="min-w-44"
									>
										<NativeSelect.Option value="">None</NativeSelect.Option>
										{#each platformTargets.filter( (target) => eligible(service, target) ) as target (target.id)}
											<NativeSelect.Option value={target.id}>{target.name}</NativeSelect.Option>
										{/each}
									</NativeSelect.Root>
								</Table.Cell>
							{/if}
							<Table.Cell class="hidden pr-4 md:table-cell">
								{#if now}
									<p class="font-mono text-sm">{now.targetName}</p>
									<p class="text-xs text-muted-foreground">{sourceLabels[now.source]}</p>
								{:else}
									<span class="text-xs text-muted-foreground">—</span>
								{/if}
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
			{#snippet footer()}
				<span>
					Order: the resource's own choice, the organisation default for the service, then for every
					service, then the oldest organisation target, then the same at platform level. Existing
					backups never move.
				</span>
			{/snippet}
		</Panel>
	{/if}

	<Panel
		title="Backup targets"
		icon={DatabaseBackupIcon}
		count={data.targets.length}
		description="Where database dumps, PITR repositories, volume snapshots and Kubernetes snapshots are written: a local directory or an object store."
		flush
	>
		{#snippet actions()}
			{#if data.canEdit && data.targets.length > 0}
				<Button size="sm" onclick={openAdd}><PlusIcon />Add target</Button>
			{/if}
		{/snippet}

		{#if data.targets.length === 0}
			<div class="p-4">
				<EmptyState
					icon={DatabaseBackupIcon}
					compact
					title="Using the built-in object store"
					description="Backups go to the platform object store. Add a target to write them to your own bucket or a directory instead."
				>
					{#if data.canEdit}
						<Button size="sm" onclick={openAdd}><PlusIcon />Add a target</Button>
					{/if}
				</EmptyState>
			</div>
		{:else}
			<Table.Root>
				<Table.Header class="bg-muted/45">
					<Table.Row>
						<Table.Head class="pl-4">Target</Table.Head>
						<Table.Head class="hidden md:table-cell">Location</Table.Head>
						<Table.Head>Status</Table.Head>
						<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each data.targets as target (target.id)}
						{@const Icon =
							target.kind === 'local'
								? FolderIcon
								: target.kind === 'share'
									? HardDriveIcon
									: CloudIcon}
						<Table.Row>
							<Table.Cell class="pl-4">
								<div class="flex items-center gap-3">
									<span
										class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
									>
										<Icon class="size-4" />
									</span>
									<div class="min-w-0 space-y-0.5">
										<p class="flex flex-wrap items-center gap-1.5">
											<span class="font-mono text-sm font-medium">{target.name}</span>
											{#if inUse.has(target.id)}
												<Badge variant="success">In use</Badge>
											{/if}
											<Badge variant="outline">
												{target.orgId === null ? 'Platform default' : 'Organisation'}
											</Badge>
										</p>
										<p class="text-xs text-muted-foreground">
											{target.kind === 'local'
												? 'Local directory'
												: target.kind === 'share'
													? `Network share (${target.share?.protocol === 'nfs' ? 'NFS' : 'SMB'}${target.share?.encrypt ? ', encrypted' : ''})`
													: target.kind === 'azure'
														? 'Azure Blob Storage'
														: target.kind === 'gcs'
															? 'Google Cloud Storage'
															: 'S3-compatible'}
											{#if target.writeOnly}· write-only key{/if}
											{#if target.objectLock}
												· <LockIcon class="inline size-3 align-[-1px]" /> object lock
											{/if}
										</p>
									</div>
								</div>
							</Table.Cell>
							<Table.Cell class="hidden max-w-80 md:table-cell">
								<p class="truncate font-mono text-xs" title={location(target)}>
									{location(target)}
								</p>
							</Table.Cell>
							<Table.Cell>
								<StatusBadge
									status={target.status}
									label={target.status === 'ok'
										? 'Reachable'
										: target.status === 'failed'
											? 'Failing'
											: 'Untested'}
								/>
								<p class="mt-1 text-xs text-muted-foreground">
									{target.lastCheckedAt
										? `Checked ${formatDateTime(target.lastCheckedAt)}`
										: 'Never checked'}
								</p>
								{#if target.lastError}
									<p class="mt-0.5 max-w-64 text-xs text-destructive" title={target.lastError}>
										{target.lastError}
									</p>
								{/if}
							</Table.Cell>
							<Table.Cell class="pr-4">
								{#if data.canEdit}
									<div class="flex items-center justify-end gap-1">
										<Button
											size="sm"
											variant="outline"
											onclick={() => test(target)}
											disabled={testing !== null}
										>
											<PlugZapIcon />{testing === target.id ? 'Testing…' : 'Test'}
										</Button>
										<RowMenu label="Actions for {target.name}">
											<DropdownMenu.Item variant="destructive" onSelect={() => remove(target)}>
												<TrashIcon />Remove target
											</DropdownMenu.Item>
										</RowMenu>
									</div>
								{/if}
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}

		{#snippet footer()}
			<span>
				With no defaults, backups go to the oldest organisation target, then the oldest platform
				target, then the built-in object store. Credentials are sealed with the org key and never
				shown again.
			</span>
		{/snippet}
	</Panel>
</div>

{#if data.canEdit}
	<FormDialog
		bind:open={addOpen}
		icon={DatabaseBackupIcon}
		title="Add a backup target"
		description="Test it after adding: Yoal checks it can reach the location, then write, list and delete a probe object."
		action="?/add"
		submitLabel="Add target"
		size="lg"
	>
		<input type="hidden" name="kind" value={kind} />
		<Field.Group>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="target-name">Name</Field.Label>
					<Input
						id="target-name"
						name="name"
						placeholder="offsite-r2"
						required
						minlength={3}
						maxlength={40}
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label>Kind</Field.Label>
					<ToggleGroup.Root
						type="single"
						variant="outline"
						value={kind}
						onValueChange={(value) => value && (kind = value as 'local' | 'share' | 's3')}
						class="w-full"
						aria-label="Target kind"
					>
						<ToggleGroup.Item value="s3" class="flex-1"><CloudIcon />S3-compatible</ToggleGroup.Item
						>
						<ToggleGroup.Item value="share" class="flex-1" disabled={data.shares.length === 0}
							><HardDriveIcon />Network share</ToggleGroup.Item
						>
						<ToggleGroup.Item value="local" class="flex-1"
							><FolderIcon />Local directory</ToggleGroup.Item
						>
					</ToggleGroup.Root>
					{#if data.shares.length === 0}
						<Field.Description>
							To back up to a NAS or a storage box, add it as a read-write share in Settings →
							Network shares first.
						</Field.Description>
					{/if}
				</Field.Field>
			</div>

			{#if kind === 'share'}
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field>
						<Field.Label for="target-share">Share</Field.Label>
						<NativeSelect.Root
							id="target-share"
							name="share"
							bind:value={shareName}
							required
							class="w-full"
						>
							{#each data.shares as share (share.name)}
								<NativeSelect.Option value={share.name}>
									{share.name} ({share.protocol === 'nfs' ? 'NFS' : 'SMB'}{share.encrypt
										? ', encrypted'
										: ''})
								</NativeSelect.Option>
							{/each}
						</NativeSelect.Root>
					</Field.Field>
					<Field.Field>
						<Field.Label for="target-folder">Folder</Field.Label>
						<Input
							id="target-folder"
							name="folder"
							placeholder={chosenShare && !chosenShare.platform && chosenShare.orgFolders[0]
								? `${chosenShare.orgFolders[0]}/backups`
								: 'yoal/backups'}
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
				</div>
				<Field.Description>
					The share must be mounted on the control plane's node, which writes every backup into it.
					Point-in-time recovery also needs it mounted on each database's node.
					{#if chosenShare && !chosenShare.platform}
						Your organisation may write under
						{chosenShare.orgFolders.map((folder) => folder || 'the whole share').join(', ')}.
					{/if}
				</Field.Description>
			{:else if kind === 'local'}
				<Field.Field>
					<Field.Label for="target-path">Directory</Field.Label>
					<Input
						id="target-path"
						name="path"
						required
						placeholder="/var/lib/yoal/backups"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>
						An absolute path on the control-plane host that the <code class="font-mono">yoal</code>
						user can write to. Prefer a separate disk or mount.
					</Field.Description>
				</Field.Field>
			{:else}
				<div class="grid gap-4 sm:grid-cols-2">
					<Field.Field class="sm:col-span-2">
						<Field.Label for="target-endpoint">
							Endpoint <span class="font-normal text-muted-foreground">optional</span>
						</Field.Label>
						<Input
							id="target-endpoint"
							name="endpoint"
							type="url"
							placeholder="https://<account>.r2.cloudflarestorage.com"
							spellcheck="false"
							class="font-mono text-sm"
						/>
						<Field.Description>Leave blank for AWS S3.</Field.Description>
					</Field.Field>
					<Field.Field>
						<Field.Label for="target-bucket">Bucket</Field.Label>
						<Input
							id="target-bucket"
							name="bucket"
							required
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="target-region">
							Region <span class="font-normal text-muted-foreground">optional</span>
						</Field.Label>
						<Input
							id="target-region"
							name="region"
							placeholder="us-east-1"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field class="sm:col-span-2">
						<Field.Label for="target-prefix">
							Path prefix <span class="font-normal text-muted-foreground">optional</span>
						</Field.Label>
						<Input
							id="target-prefix"
							name="pathPrefix"
							placeholder="yoal/backups"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="target-key">Access key ID</Field.Label>
						<Input
							id="target-key"
							name="accessKeyId"
							required
							autocomplete="off"
							spellcheck="false"
							class="font-mono text-sm"
						/>
					</Field.Field>
					<Field.Field>
						<Field.Label for="target-secret">Secret access key</Field.Label>
						<Input
							id="target-secret"
							name="secretAccessKey"
							type="password"
							required
							autocomplete="new-password"
							class="font-mono text-sm"
						/>
					</Field.Field>
				</div>
			{/if}

			<Field.Set>
				<Field.Legend variant="label">Options</Field.Legend>
				<Field.Group class="gap-3">
					<Field.Field orientation="horizontal">
						<Checkbox id="target-write-only" name="writeOnly" />
						<Field.Content>
							<Field.Label for="target-write-only">Write-only credentials</Field.Label>
							<Field.Description>
								The key can't delete, so the test expects delete to be denied and retention pruning
								needs a privileged key.
							</Field.Description>
						</Field.Content>
					</Field.Field>
					{#if kind === 's3'}
						<Field.Field orientation="horizontal">
							<Checkbox id="target-object-lock" name="objectLock" />
							<Field.Content>
								<Field.Label for="target-object-lock">Bucket uses object lock</Field.Label>
								<Field.Description
									>The bucket enforces S3 object lock on what Yoal writes.</Field.Description
								>
							</Field.Content>
						</Field.Field>
					{/if}
					{#if data.canPlatform}
						<Field.Field orientation="horizontal">
							<Checkbox id="target-platform" name="platform" />
							<Field.Content>
								<Field.Label for="target-platform">Platform default</Field.Label>
								<Field.Description>
									Visible to every organisation; used by those with no target or default of their
									own.
								</Field.Description>
							</Field.Content>
						</Field.Field>
					{/if}
				</Field.Group>
			</Field.Set>
		</Field.Group>
	</FormDialog>
{/if}
