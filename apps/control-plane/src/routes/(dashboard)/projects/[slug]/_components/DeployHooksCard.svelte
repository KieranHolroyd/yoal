<script lang="ts">
	import { page } from '$app/state';
	import WebhookIcon from '@lucide/svelte/icons/webhook';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import type { DeployHookSecretView, DeployHookView } from '@yoal/contracts';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as Table from '#lib/components/ui/table/index.js';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import { formatDateTime } from '../../../_lib/format.js';

	/**
	 * Deploy hooks (D383): a URL that builds (git projects) or redeploys (everything else) when it
	 * receives a POST. The token is shown once, right after it is minted or rotated.
	 */
	let {
		hooks,
		hasGitSource,
		canManage
	}: {
		hooks: DeployHookView[];
		hasGitSource: boolean;
		canManage: boolean;
	} = $props();

	let createOpen = $state(false);

	/** The secret from the last create or rotate, read from the action result. */
	const secret = $derived(
		(page.form as { deployHookSecret?: DeployHookSecretView } | null)?.deployHookSecret ?? null
	);

	function rotate(hook: DeployHookView) {
		askConfirm({
			title: `Rotate “${hook.name}”?`,
			description:
				'A new URL is shown once. The current URL stops working at once, so update every place that calls it.',
			confirmLabel: 'Rotate URL',
			action: '?/rotateDeployHook',
			fields: { hookId: hook.id }
		});
	}

	function revoke(hook: DeployHookView) {
		askConfirm({
			title: `Revoke “${hook.name}”?`,
			description:
				'Calls to its URL fail from now on. This cannot be undone; create a new hook instead.',
			confirmLabel: 'Revoke hook',
			tone: 'danger',
			action: '?/revokeDeployHook',
			fields: { hookId: hook.id }
		});
	}
</script>

<Card.Root class="gap-0 py-0">
	<Card.Header class="border-b py-4">
		<Card.Title class="flex items-center gap-2">
			<WebhookIcon class="size-4 text-muted-foreground" />
			Deploy hooks
		</Card.Title>
		<Card.Description>
			{hasGitSource
				? 'A POST to a hook URL queues a build of the hook’s ref (or ?ref=…) and promotes it when it succeeds.'
				: 'A POST to a hook URL redeploys what production serves, with today’s runtime settings and variables.'}
			Calls are rate-limited and recorded in the audit log.
		</Card.Description>
		{#if canManage}
			<Card.Action class="self-center">
				<Button variant="outline" size="sm" onclick={() => (createOpen = true)}
					><PlusIcon />New hook</Button
				>
			</Card.Action>
		{/if}
	</Card.Header>
	<Card.Content class="space-y-4 py-4">
		{#if secret}
			<Alert.Root>
				<Alert.Title>Copy the URL for “{secret.name}” now</Alert.Title>
				<Alert.Description class="space-y-2">
					<p>It is not shown again. Anyone with it can trigger a deploy of this project.</p>
					<div class="flex items-center gap-2">
						<code
							class="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 font-mono text-xs"
							title={secret.url}>{secret.url}</code
						>
						<CopyButton value={secret.url} label="Copy hook URL" />
					</div>
					<p class="font-mono text-xs text-muted-foreground">curl -X POST '{secret.url}'</p>
				</Alert.Description>
			</Alert.Root>
		{/if}
		{#if hooks.length === 0}
			<p class="text-sm text-muted-foreground">
				No hooks yet. Create one to deploy from a CMS, a cron job or another CI system.
			</p>
		{:else}
			<Table.Root>
				<Table.Header>
					<Table.Row>
						<Table.Head>Name</Table.Head>
						{#if hasGitSource}<Table.Head>Ref</Table.Head>{/if}
						<Table.Head>Token</Table.Head>
						<Table.Head class="hidden md:table-cell">Last used</Table.Head>
						<Table.Head class="w-0"><span class="sr-only">Actions</span></Table.Head>
					</Table.Row>
				</Table.Header>
				<Table.Body>
					{#each hooks as hook (hook.id)}
						<Table.Row>
							<Table.Cell class="font-medium">{hook.name}</Table.Cell>
							{#if hasGitSource}
								<Table.Cell class="font-mono text-xs">{hook.ref ?? 'source branch'}</Table.Cell>
							{/if}
							<Table.Cell
								><Badge variant="outline" class="font-mono">…{hook.tokenHint}</Badge></Table.Cell
							>
							<Table.Cell class="hidden text-xs text-muted-foreground md:table-cell">
								{#if hook.lastUsedAt}<time datetime={hook.lastUsedAt}
										>{formatDateTime(hook.lastUsedAt)}</time
									>{:else}never{/if}
							</Table.Cell>
							<Table.Cell>
								{#if canManage}
									<div class="flex justify-end gap-1">
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label="Rotate the URL of {hook.name}"
											onclick={() => rotate(hook)}><RefreshCwIcon /></Button
										>
										<Button
											variant="ghost"
											size="icon-sm"
											aria-label="Revoke {hook.name}"
											onclick={() => revoke(hook)}><TrashIcon /></Button
										>
									</div>
								{/if}
							</Table.Cell>
						</Table.Row>
					{/each}
				</Table.Body>
			</Table.Root>
		{/if}
	</Card.Content>
</Card.Root>

{#if canManage}
	<FormDialog
		bind:open={createOpen}
		icon={WebhookIcon}
		title="New deploy hook"
		description="The URL is shown once after you create it."
		action="?/createDeployHook"
		submitLabel="Create hook"
	>
		<Field.Group>
			<Field.Field>
				<Field.Label for="hook-name">Name</Field.Label>
				<Input id="hook-name" name="name" required maxlength={60} placeholder="CMS publish" />
			</Field.Field>
			{#if hasGitSource}
				<Field.Field>
					<Field.Label for="hook-ref">Ref</Field.Label>
					<Input
						id="hook-ref"
						name="ref"
						maxlength={255}
						placeholder="source branch"
						class="font-mono text-sm"
					/>
					<Field.Description
						>Branch, tag or commit to build. A call can pass ?ref= instead.</Field.Description
					>
				</Field.Field>
			{/if}
		</Field.Group>
	</FormDialog>
{/if}
