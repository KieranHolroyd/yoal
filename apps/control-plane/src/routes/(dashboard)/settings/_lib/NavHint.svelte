<script lang="ts" module>
	import type { BackupStatus } from './backup-status.js';

	/**
	 * The sections that can show a count or a dot. Only these get a hint slot in the pane: an empty
	 * slot still takes 12px of the row, which is what a long label ("Kubernetes component") needs.
	 * Keep in step with the branches at the bottom of this file.
	 */
	export const HINTED_SECTIONS: ReadonlySet<string> = new Set([
		'members',
		'api-keys',
		'connected-apps',
		'notifications',
		'assistant',
		'backups',
		'updates'
	]);

	export interface Hints {
		members: number | null;
		invitations: number | null;
		apiKeys: number | null;
		connectedApps: number | null;
		platform: {
			availability: string | null;
			email: boolean;
			alerts: boolean;
			assistant: boolean;
			backups: Promise<BackupStatus | null>;
		} | null;
	}
</script>

<script lang="ts">
	import ArrowUpRightIcon from '@lucide/svelte/icons/arrow-up-right';
	import { isTerminalActivity } from '@yoal/contracts';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import type { Tone } from '#lib/status.js';
	import type { SectionId } from './sections.js';

	/** The quiet detail at the end of a settings nav item: a count, or a status dot. */
	let {
		id,
		hints,
		linkOut = false
	}: {
		id: SectionId;
		/** Null on a page whose load does not provide them: the item then shows no count or dot. */
		hints: Hints | null;
		/** The section lives in another area, so opening it leaves this pane. */
		linkOut?: boolean;
	} = $props();

	/** The update notice and the running updater both come from the notification centre. */
	const updating = $derived(
		inbox.active.some((a) => a.source === 'self-update' && !isTerminalActivity(a.status))
	);
	const update = $derived(
		inbox.notices.find((n) => n.id === 'update-available' || n.id === 'update-approval') ?? null
	);

	const dot: Record<Tone, string> = {
		success: 'bg-success',
		warning: 'bg-warning',
		danger: 'bg-destructive',
		info: 'bg-info',
		brand: 'bg-brand',
		neutral: 'bg-muted-foreground/50'
	};

	/**
	 * The backup status is streamed, and pages that poll (Nodes) hand over a new promise each time.
	 * The dot keeps the last answer until the next one arrives, so it does not blink on every poll.
	 */
	let backup = $state<BackupStatus | null>(null);
	$effect(() => {
		const pending = hints?.platform?.backups;
		if (!pending) {
			backup = null;
			return;
		}
		let current = true;
		pending.then(
			(status) => {
				if (current) backup = status;
			},
			() => {
				// A failed status check shows no dot; the Platform backups page reports the error.
				if (current) backup = null;
			}
		);
		return () => {
			current = false;
		};
	});

	const notifications = $derived.by((): { tone: Tone; label: string } | null => {
		const platform = hints?.platform;
		if (!platform) return null;
		if (!platform.email && !platform.alerts)
			return { tone: 'warning', label: 'Email and alerts not set up' };
		if (!platform.email) return { tone: 'warning', label: 'Email not set up' };
		if (!platform.alerts) return { tone: 'warning', label: 'No alert channel' };
		return { tone: 'success', label: 'Email and alerts on' };
	});
</script>

{#snippet countHint(value: number | null)}
	{#if value !== null && value > 0}
		<span class="ml-auto text-xs text-muted-foreground tabular-nums">{value}</span>
	{/if}
{/snippet}

{#snippet dotHint(tone: Tone, label: string)}
	<span class="ml-auto flex items-center" title={label}>
		<span class="size-1.5 rounded-full {dot[tone]}" aria-hidden="true"></span>
		<span class="sr-only">({label})</span>
	</span>
{/snippet}

{#if linkOut}
	<ArrowUpRightIcon class="ml-auto size-3.5! text-muted-foreground" aria-hidden="true" />
{:else if !hints}
	<!-- No hints were loaded for this page. -->
{:else if id === 'members'}
	{#if hints.invitations}
		<span
			class="ml-auto rounded-full bg-info/10 px-1.5 text-[0.7rem] font-medium text-info tabular-nums"
			title="{hints.invitations} pending {hints.invitations === 1 ? 'invitation' : 'invitations'}"
		>
			+{hints.invitations}
		</span>
	{:else}
		{@render countHint(hints.members)}
	{/if}
{:else if id === 'api-keys'}
	{@render countHint(hints.apiKeys)}
{:else if id === 'connected-apps'}
	{@render countHint(hints.connectedApps)}
{:else if id === 'notifications' && notifications}
	{@render dotHint(notifications.tone, notifications.label)}
{:else if id === 'assistant' && hints.platform?.assistant}
	{@render dotHint('success', 'On')}
{:else if id === 'backups' && backup}
	{@render dotHint(backup.tone, backup.label)}
{:else if id === 'updates' && updating}
	<span class="ml-auto flex items-center" title="Updating">
		<span class="size-1.5 animate-pulse rounded-full bg-info" aria-hidden="true"></span>
		<span class="sr-only">(Updating)</span>
	</span>
{:else if id === 'updates' && update}
	<span
		class="ml-auto rounded-full px-1.5 font-mono text-[0.7rem] font-medium {update.id ===
		'update-approval'
			? 'bg-warning/10 text-warning'
			: 'bg-brand/10 text-brand'}"
		title={update.title}
	>
		{update.version}
	</span>
{/if}
