<script lang="ts">
	/**
	 * The organisation's own alert channels (docs/ALERTS.md §10, D422): Slack, Discord, a signed
	 * webhook, email addresses or ntfy. Destinations and secrets are sealed with the org's key and
	 * only a masked target comes back. Rules that pick no channel use every enabled org channel,
	 * falling back to the platform's when the org has none.
	 */
	import {
		orgChannelKinds,
		type OrgChannelConfig,
		type OrgChannelKind,
		type OrgChannelView
	} from '@yoal/contracts';
	import { createQuery, useQueryClient } from '@tanstack/svelte-query';
	import { toast } from '#lib/inbox/toast.js';
	import PencilIcon from '@lucide/svelte/icons/pencil';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SendIcon from '@lucide/svelte/icons/send';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import UsersIcon from '@lucide/svelte/icons/users';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { errorText } from '#lib/query.js';
	import Panel from '../../_lib/Panel.svelte';
	import { formatRelative } from '../../_lib/format.js';
	import { confirmAction } from '../../dashboards/_lib/ConfirmDialog.svelte';
	import {
		createOrgChannel,
		deleteOrgChannel,
		keys,
		listOrgChannels,
		testOrgChannel,
		updateOrgChannel
	} from './api.js';

	const queryClient = useQueryClient();
	const query = createQuery(() => ({
		queryKey: keys.orgChannels,
		queryFn: ({ signal }) => listOrgChannels(signal)
	}));
	const view = $derived(query.data);

	const KIND_LABEL: Record<OrgChannelKind, string> = {
		slack: 'Slack',
		discord: 'Discord',
		webhook: 'Webhook',
		email: 'Email',
		ntfy: 'ntfy'
	};

	function refresh() {
		void queryClient.invalidateQueries({ queryKey: keys.orgChannels });
		void queryClient.invalidateQueries({ queryKey: keys.overview });
	}

	// --- add / edit dialog -------------------------------------------------------------------------

	let open = $state(false);
	let editing = $state<OrgChannelView | null>(null);
	let name = $state('');
	let kind = $state<OrgChannelKind>('slack');
	let url = $state('');
	let secret = $state('');
	let emails = $state('');
	let saving = $state(false);
	let failure = $state<string | null>(null);

	function openDialog(channel: OrgChannelView | null) {
		editing = channel;
		name = channel?.name ?? '';
		kind = channel?.kind ?? 'slack';
		url = '';
		secret = '';
		emails = '';
		failure = null;
		open = true;
	}

	/** The config to send, or null to keep the stored destination (editing, nothing typed). */
	function config(): OrgChannelConfig | null {
		if (kind === 'email') {
			const to = emails
				.split(/[\s,;]+/)
				.map((item) => item.trim())
				.filter(Boolean);
			return to.length ? { kind, to } : null;
		}
		if (!url.trim()) return null;
		if (kind === 'webhook')
			return { kind, url: url.trim(), ...(secret ? { secret } : {}) } as OrgChannelConfig;
		if (kind === 'ntfy')
			return { kind, url: url.trim(), ...(secret ? { token: secret } : {}) } as OrgChannelConfig;
		return { kind, url: url.trim() };
	}

	async function save(event: SubmitEvent) {
		event.preventDefault();
		failure = null;
		const next = config();
		if (!editing && !next) {
			failure = kind === 'email' ? 'Add at least one address.' : 'Enter the URL.';
			return;
		}
		saving = true;
		try {
			if (editing) {
				await updateOrgChannel(editing.id, {
					name: name.trim(),
					...(next ? { config: next } : {})
				});
				toast.success('Channel saved');
			} else {
				await createOrgChannel({ name: name.trim(), config: next! });
				toast.success('Channel added');
			}
			refresh();
			open = false;
		} catch (error) {
			failure = errorText(error, 'Could not save the channel.');
		} finally {
			saving = false;
		}
	}

	// --- row actions ---------------------------------------------------------------------------------

	let testing = $state<string | null>(null);

	async function test(channel: OrgChannelView) {
		testing = channel.id;
		try {
			const delivery = await testOrgChannel(channel.id);
			const outcome = Object.values(delivery)[0] ?? 'ok';
			if (outcome === 'ok') toast.success(`Test sent via ${channel.name}`);
			else toast.error(`${channel.name}: ${outcome}`);
			refresh();
		} catch (error) {
			toast.error(errorText(error, 'The test failed.'));
		} finally {
			testing = null;
		}
	}

	async function toggle(channel: OrgChannelView, enabled: boolean) {
		try {
			await updateOrgChannel(channel.id, { enabled });
			refresh();
		} catch (error) {
			toast.error(errorText(error, 'Could not update the channel.'));
		}
	}

	function remove(channel: OrgChannelView) {
		confirmAction({
			title: `Delete ${channel.name}?`,
			description:
				'Rules that pick it stop sending there; rules with no channels picked use the remaining ones.',
			confirmLabel: 'Delete channel',
			run: async () => {
				await deleteOrgChannel(channel.id);
				refresh();
				toast.success('Channel deleted');
			}
		});
	}
</script>

{#if query.isPending}
	<Skeleton class="h-24" />
{:else if query.error}
	<Notice tone="danger" title="Could not load your channels">{errorText(query.error)}</Notice>
{:else if view}
	<Panel
		title="Your organisation’s channels"
		icon={UsersIcon}
		count={view.channels.length}
		description="Alerts from your rules go here first. With none enabled they use the platform’s channels{view
			.platformChannels.length
			? ` (${view.platformChannels.join(', ')})`
			: ''}."
		flush
	>
		{#snippet actions()}
			{#if view.canEdit}
				<Button size="sm" onclick={() => openDialog(null)}><PlusIcon />Add channel</Button>
			{/if}
		{/snippet}
		{#if view.channels.length === 0}
			<p class="px-4 py-6 text-sm text-muted-foreground">
				None yet. Add Slack, Discord, a webhook, email addresses or an ntfy topic to send your
				alerts somewhere your team watches.
			</p>
		{:else}
			<ul class="divide-y">
				{#each view.channels as channel (channel.id)}
					<li class="flex flex-wrap items-center gap-3 px-4 py-3">
						<div class="min-w-0 flex-1">
							<div class="flex flex-wrap items-center gap-2">
								<span class="font-medium">{channel.name}</span>
								<Badge variant="secondary">{KIND_LABEL[channel.kind]}</Badge>
								<code class="font-mono text-xs text-muted-foreground">{channel.ref}</code>
							</div>
							<p class="truncate font-mono text-xs text-muted-foreground">{channel.target}</p>
							{#if channel.lastUsedAt}
								<p
									class="text-xs {channel.lastResult === 'ok'
										? 'text-muted-foreground'
										: 'text-destructive'}"
								>
									Last used {formatRelative(channel.lastUsedAt)}: {channel.lastResult === 'ok'
										? 'delivered'
										: channel.lastResult}
								</p>
							{/if}
						</div>
						{#if view.canEdit}
							<Switch
								checked={channel.enabled}
								onCheckedChange={(on) => toggle(channel, on)}
								aria-label="{channel.enabled ? 'Disable' : 'Enable'} {channel.name}"
							/>
							<Button
								size="sm"
								variant="ghost"
								onclick={() => test(channel)}
								disabled={testing !== null || !channel.enabled}
								>{#if testing === channel.id}<Spinner />{:else}<SendIcon />{/if}Test</Button
							>
							<Button
								size="icon-sm"
								variant="ghost"
								aria-label="Edit {channel.name}"
								onclick={() => openDialog(channel)}><PencilIcon /></Button
							>
							<Button
								size="icon-sm"
								variant="ghost"
								aria-label="Delete {channel.name}"
								onclick={() => remove(channel)}><Trash2Icon /></Button
							>
						{:else}
							<Badge variant={channel.enabled ? 'success' : 'neutral'}
								>{channel.enabled ? 'Enabled' : 'Off'}</Badge
							>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</Panel>
{/if}

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg">
		<form class="contents" onsubmit={save}>
			<Dialog.Header>
				<Dialog.Title>{editing ? `Edit ${editing.name}` : 'Add an alert channel'}</Dialog.Title>
				<Dialog.Description>
					{editing
						? 'Leave the destination empty to keep the current one.'
						: 'Destinations and secrets are encrypted with your organisation’s key.'}
				</Dialog.Description>
			</Dialog.Header>
			<div class="grid gap-4">
				<label class="block space-y-1.5">
					<span class="text-sm font-medium">Name</span>
					<Input bind:value={name} maxlength={60} placeholder="On-call Slack" required />
				</label>
				<label class="block space-y-1.5">
					<span class="text-sm font-medium">Kind</span>
					<NativeSelect.Root bind:value={kind} class="w-full" disabled={editing !== null}>
						{#each orgChannelKinds as option (option)}
							<NativeSelect.Option value={option}>{KIND_LABEL[option]}</NativeSelect.Option>
						{/each}
					</NativeSelect.Root>
				</label>
				{#if kind === 'email'}
					<label class="block space-y-1.5">
						<span class="text-sm font-medium">Addresses</span>
						<Input
							bind:value={emails}
							placeholder="oncall@example.com, team@example.com"
							required={!editing}
						/>
						<span class="block text-xs text-muted-foreground"
							>Up to 10, sent through the platform’s mail server.</span
						>
					</label>
				{:else}
					<label class="block space-y-1.5">
						<span class="text-sm font-medium"
							>{kind === 'ntfy' ? 'Topic URL' : kind === 'webhook' ? 'URL' : 'Webhook URL'}</span
						>
						<Input
							type="url"
							bind:value={url}
							class="font-mono text-xs"
							placeholder={kind === 'slack'
								? 'https://hooks.slack.com/services/…'
								: kind === 'discord'
									? 'https://discord.com/api/webhooks/…'
									: kind === 'ntfy'
										? 'https://ntfy.sh/my-alerts'
										: 'https://example.com/hooks/yoal'}
							required={!editing}
						/>
						<span class="block text-xs text-muted-foreground"
							>A public https address; private and internal addresses are refused.</span
						>
					</label>
					{#if kind === 'webhook' || kind === 'ntfy'}
						<label class="block space-y-1.5">
							<span class="text-sm font-medium"
								>{kind === 'webhook' ? 'Signing secret' : 'Access token'}
								<span class="font-normal text-muted-foreground">(optional)</span></span
							>
							<Input type="password" bind:value={secret} maxlength={256} autocomplete="off" />
							{#if kind === 'webhook'}
								<span class="block text-xs text-muted-foreground"
									>Signs each request with <code>X-Yoal-Signature</code>, like the platform webhook.</span
								>
							{/if}
						</label>
					{/if}
				{/if}
			</div>
			{#if failure}<p class="text-sm text-destructive" role="alert">{failure}</p>{/if}
			<Dialog.Footer>
				<Dialog.Close
					>{#snippet child({ props })}<Button {...props} variant="outline">Cancel</Button
						>{/snippet}</Dialog.Close
				>
				<Button type="submit" disabled={saving}>
					{#if saving}<Spinner />{/if}{editing ? 'Save' : 'Add channel'}
				</Button>
			</Dialog.Footer>
		</form>
	</Dialog.Content>
</Dialog.Root>
