<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import FileTextIcon from '@lucide/svelte/icons/file-text';
	import MailIcon from '@lucide/svelte/icons/mail';
	import MailOpenIcon from '@lucide/svelte/icons/mail-open';
	import PaperclipIcon from '@lucide/svelte/icons/paperclip';
	import TrashIcon from '@lucide/svelte/icons/trash';
	import { EMAIL_SPAM_SCORES } from '@yoal/contracts';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import DetailList from '#lib/components/yoal/DetailList.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import Panel from '../../../_lib/Panel.svelte';
	import ServiceHeader from '../../../_lib/service/ServiceHeader.svelte';
	import { formatBytes, formatDate, formatDateTime, formatRelative } from '../../../_lib/format.js';
	import { messageFrame } from '../../_lib/message-frame.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const message = $derived(data.message);

	let mounted = $state(false);
	onMount(() => {
		mounted = true;
		if (!message.read)
			void runAction('?/read', { read: 'true' }, { apply: false, toast: false });
	});

	const frame = $derived(mounted && message.html ? messageFrame(message.html) : null);
	let plain = $state(false);
	const showText = $derived(!message.html || plain);

	const CHECKS = $derived([
		{ name: 'SPF', result: message.spf },
		{ name: 'DKIM', result: message.dkim },
		{ name: 'DMARC', result: message.dmarc }
	]);
	const checkTone = (result: string) =>
		result === 'pass' ? 'success' : result === 'fail' ? 'danger' : 'neutral';

	async function markUnread() {
		const result = await runAction('?/read', { read: '' }, { apply: false });
		if (result.type === 'success') await goto(resolve('/(dashboard)/email/inbox'));
	}

	function remove() {
		askConfirm({
			title: 'Delete this message?',
			description: 'It is deleted for everyone in the organisation and cannot be brought back.',
			confirmLabel: 'Delete message',
			tone: 'danger',
			action: '?/delete'
		});
	}
</script>

<svelte:head>
	<title>{message.subject || '(no subject)'} · Inbox · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<ServiceHeader
		icon={MailOpenIcon}
		title={message.subject || '(no subject)'}
		target="page.email.received"
	>
		{#snippet meta()}
			<span class="text-sm">{message.fromName || message.from || 'Unknown sender'}</span>
			<span aria-hidden="true">·</span>
			<time class="text-xs" datetime={message.receivedAt} title={formatDateTime(message.receivedAt)}
				>{formatRelative(message.receivedAt)}</time
			>
		{/snippet}
		<Button variant="outline" onclick={markUnread}><MailIcon />Mark unread</Button>
		{#if message.stored}
			<Button variant="outline" href="/api/v1/email/inbox/{message.id}/raw" download
				><DownloadIcon />Original</Button
			>
		{/if}
		<Button variant="outline" onclick={remove}><TrashIcon />Delete</Button>
	</ServiceHeader>

	{#if message.spam}
		<Notice tone="danger" title="This looks like spam or a fake sender">
			Don't follow its links or open its attachments unless you expected it. It was not forwarded.
			{#if message.spamReasons.length > 0}
				<ul class="mt-2 list-disc space-y-0.5 pl-4 text-xs">
					{#each message.spamReasons as reason, index (index)}<li class="break-words">
							{reason}
						</li>{/each}
				</ul>
			{/if}
		</Notice>
	{/if}

	<div class="grid items-start gap-5 xl:grid-cols-5">
		<Panel title="Message" icon={FileTextIcon} class="xl:col-span-3" flush>
			{#snippet actions()}
				{#if message.html && message.text}
					<Button variant="ghost" size="sm" onclick={() => (plain = !plain)}
						>{plain ? 'Show formatted' : 'Show plain text'}</Button
					>
				{/if}
			{/snippet}
			{#if !message.stored}
				<p class="p-4 text-sm text-muted-foreground">
					This address only forwards, so Yoal did not keep the message itself.
				</p>
			{:else if showText}
				{#if message.text}
					<pre
						class="max-h-[75vh] overflow-auto p-4 font-sans text-sm break-words whitespace-pre-wrap">{message.text}</pre>
				{:else}
					<p class="p-4 text-sm text-muted-foreground">
						There is no text to show. Download the original to see everything that was sent.
					</p>
				{/if}
			{:else if frame}
				<!-- No scripts and no origin of its own; links open in a new tab. -->
				<iframe
					title="Message content"
					sandbox="allow-popups allow-popups-to-escape-sandbox"
					referrerpolicy="no-referrer"
					srcdoc={frame.srcdoc}
					class="block h-[65vh] w-full resize-y bg-white"
				></iframe>
			{:else}
				<p class="p-4 text-sm text-muted-foreground">Opening the message…</p>
			{/if}
			{#snippet footer()}
				{#if frame?.blockedImages && !showText}
					Pictures from the internet are blocked, so the sender can't tell you opened it.
				{/if}
				Yoal deletes {message.stored ? 'it' : 'this entry'} on {formatDate(message.expiresAt)}.
			{/snippet}
		</Panel>

		<div class="space-y-5 xl:col-span-2">
			<Panel title="Details" icon={MailIcon}>
				<DetailList>
					<dt>From</dt>
					<dd class="font-mono text-xs break-all">{message.from || '—'}</dd>
					<dt>Delivered to</dt>
					<dd class="font-mono text-xs break-all">{message.recipient}</dd>
					{#if message.to.length > 0}
						<dt>To</dt>
						<dd class="text-xs break-words">{message.to.join(', ')}</dd>
					{/if}
					{#if message.cc.length > 0}
						<dt>Cc</dt>
						<dd class="text-xs break-words">{message.cc.join(', ')}</dd>
					{/if}
					{#if message.replyTo.length > 0}
						<dt>Reply to</dt>
						<dd class="text-xs break-words">{message.replyTo.join(', ')}</dd>
					{/if}
					{#if message.forwardedTo.length > 0}
						<dt>Forwarded to</dt>
						<dd class="font-mono text-xs break-all">{message.forwardedTo.join(', ')}</dd>
					{/if}
					<dt>Received</dt>
					<dd class="text-xs">{formatDateTime(message.receivedAt)}</dd>
					<dt>Size</dt>
					<dd class="text-xs tabular-nums">{formatBytes(message.sizeBytes)}</dd>
					<dt>Sender checks</dt>
					<dd class="flex flex-wrap gap-1.5">
						{#each CHECKS as check (check.name)}
							<StatusBadge
								status={check.result}
								label="{check.name} {check.result}"
								tone={checkTone(check.result)}
							/>
						{/each}
					</dd>
					<dt>Spam score</dt>
					<dd class="text-xs tabular-nums">
						{#if message.spamScore === null}
							Not checked
						{:else}
							{message.spamScore}
							<span class="text-muted-foreground">(suspicious from {EMAIL_SPAM_SCORES.mark})</span>
						{/if}
					</dd>
				</DetailList>
			</Panel>

			{#if message.attachmentList.length > 0}
				<Panel title="Attachments" icon={PaperclipIcon} count={message.attachmentList.length}>
					<ul class="space-y-2">
						{#each message.attachmentList as attachment (attachment.index)}
							<li class="flex items-center gap-3">
								<div class="min-w-0 flex-1">
									<p class="truncate text-sm" title={attachment.filename}>{attachment.filename}</p>
									<p class="text-xs text-muted-foreground">
										{attachment.contentType} · {formatBytes(attachment.sizeBytes)}
									</p>
								</div>
								<Button
									variant="outline"
									size="sm"
									href="/api/v1/email/inbox/{message.id}/attachments/{attachment.index}"
									download
									aria-label="Download {attachment.filename}"
								>
									<DownloadIcon />Download
								</Button>
							</li>
						{/each}
					</ul>
					{#snippet footer()}Yoal does not scan attachments for viruses.{/snippet}
				</Panel>
			{/if}
		</div>
	</div>
</div>
