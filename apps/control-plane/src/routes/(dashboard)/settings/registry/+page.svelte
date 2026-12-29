<script lang="ts">
	import { resolve } from '$app/paths';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import PackageIcon from '@lucide/svelte/icons/package';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import type { RegistryCredentialView } from '@yoal/contracts';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as DropdownMenu from '#lib/components/ui/dropdown-menu/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import RowMenu from '../../_lib/RowMenu.svelte';
	import { formatDateTime } from '../../_lib/format.js';
	import type { PageProps } from './$types';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';

	let { data }: PageProps = $props();

	let addOpen = $state(false);
	let editOpen = $state(false);
	let editing = $state<RegistryCredentialView | null>(null);
	function edit(credential: RegistryCredentialView) {
		editing = credential;
		editOpen = true;
	}

	function remove(credential: RegistryCredentialView) {
		askConfirm({
			title: `Delete ${credential.name}?`,
			description: `Nodes stop authenticating to ${credential.registry}. Running containers keep the image they already pulled, but a private image from ${credential.registry} will fail to pull on its next deploy or move.`,
			confirmLabel: 'Delete credential',
			tone: 'danger',
			action: '?/remove',
			fields: { name: credential.name }
		});
	}
</script>

<SettingsHeader id="registry" />

<div class="space-y-6">
	<Panel
		title="Registry credentials"
		icon={PackageIcon}
		count={data.credentials.length}
		description="One login per registry host. Deploys use it to pin an image's tag to its digest, and nodes use it to pull."
		flush
	>
		{#snippet actions()}
			{#if data.canEdit && data.credentials.length > 0}
				<Button size="sm" onclick={() => (addOpen = true)}><PlusIcon />Add credential</Button>
			{/if}
		{/snippet}

		{#if data.credentials.length === 0}
			<div class="p-4">
				<EmptyState
					icon={PackageIcon}
					compact
					title="Public images only"
					description="Containers can pull public images from any registry. Add a credential to pull private images from GHCR, Docker Hub or your own registry."
				>
					{#if data.canEdit}
						<Button size="sm" onclick={() => (addOpen = true)}><PlusIcon />Add a credential</Button>
					{/if}
				</EmptyState>
			</div>
		{:else}
			<Table.Root>
				<Table.Header class="bg-muted/45">
					<Table.Row>
						<Table.Head class="pl-4">Credential</Table.Head>
						<Table.Head>Registry</Table.Head>
						<Table.Head class="hidden md:table-cell">Last used</Table.Head>
						<Table.Head class="w-0 pr-4"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each data.credentials as credential (credential.id)}
						<Table.Row>
							<Table.Cell class="pl-4">
								<div class="flex items-center gap-3">
									<span
										class="flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground"
									>
										<KeyRoundIcon class="size-4" />
									</span>
									<div class="min-w-0 space-y-0.5">
										<p class="font-mono text-sm font-medium">{credential.name}</p>
										<p class="text-xs text-muted-foreground">{credential.username}</p>
									</div>
								</div>
							</Table.Cell>
							<Table.Cell><span class="font-mono text-xs">{credential.registry}</span></Table.Cell>
							<Table.Cell class="hidden text-xs text-muted-foreground md:table-cell">
								{credential.lastUsedAt ? formatDateTime(credential.lastUsedAt) : 'Never'}
							</Table.Cell>
							<Table.Cell class="pr-4">
								{#if data.canEdit}
									<div class="flex justify-end">
										<RowMenu label="Actions for {credential.name}">
											<DropdownMenu.Item onSelect={() => edit(credential)}>
												<PencilIcon />Change login
											</DropdownMenu.Item>
											<DropdownMenu.Item variant="destructive" onSelect={() => remove(credential)}>
												<TrashIcon />Delete credential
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
				These are logins for registries elsewhere. Images stored on this Yoal are under
				<a href={resolve('/(dashboard)/registry')} class="underline underline-offset-4"
					>Container images</a
				>. Passwords and tokens are sealed with the organisation key and never shown again. They
				reach a node only when it pulls, as a root-only auth file beside the container.
			</span>
		{/snippet}
	</Panel>
</div>

{#if data.canEdit}
	<FormDialog
		bind:open={addOpen}
		icon={PackageIcon}
		title="Add a registry credential"
		description="Use a read-only token where the registry offers one: a GitHub token with read:packages, a Docker Hub access token."
		action="?/add"
		submitLabel="Save credential"
	>
		<Field.Group>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="credential-name">Name</Field.Label>
					<Input
						id="credential-name"
						name="name"
						placeholder="ghcr"
						required
						minlength={3}
						maxlength={40}
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="credential-registry">Registry host</Field.Label>
					<Input
						id="credential-registry"
						name="registry"
						placeholder="ghcr.io"
						required
						autocapitalize="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
					<Field.Description>Use docker.io for Docker Hub.</Field.Description>
				</Field.Field>
				<Field.Field>
					<Field.Label for="credential-username">Username</Field.Label>
					<Input
						id="credential-username"
						name="username"
						required
						autocomplete="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="credential-password">Password or token</Field.Label>
					<Input
						id="credential-password"
						name="password"
						type="password"
						required
						autocomplete="new-password"
						class="font-mono text-sm"
					/>
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>

	<FormDialog
		bind:open={editOpen}
		icon={KeyRoundIcon}
		title="Change {editing?.name ?? 'credential'}"
		description="Leave a field blank to keep it. The next pull from {editing?.registry ??
			'the registry'} uses the new login."
		action="?/update"
		submitLabel="Save changes"
	>
		<input type="hidden" name="name" value={editing?.name ?? ''} />
		<Field.Group>
			<div class="grid gap-4 sm:grid-cols-2">
				<Field.Field>
					<Field.Label for="edit-username">Username</Field.Label>
					<Input
						id="edit-username"
						name="username"
						placeholder={editing?.username ?? ''}
						autocomplete="off"
						spellcheck="false"
						class="font-mono text-sm"
					/>
				</Field.Field>
				<Field.Field>
					<Field.Label for="edit-password">New password or token</Field.Label>
					<Input
						id="edit-password"
						name="password"
						type="password"
						autocomplete="new-password"
						class="font-mono text-sm"
					/>
				</Field.Field>
			</div>
		</Field.Group>
	</FormDialog>
{/if}
