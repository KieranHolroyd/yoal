<script lang="ts">
	import BellIcon from '@lucide/svelte/icons/bell';
	import BellRingIcon from '@lucide/svelte/icons/bell-ring';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import SquareIcon from '@lucide/svelte/icons/square';
	import { isTerminalActivity, type ActivityView } from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import ActivityProgress from './ActivityProgress.svelte';
	import {
		activitySummary,
		ago,
		elapsed,
		sourceInfo,
		statusLabel,
		statusTone,
		toneClass
	} from './format.js';
	import { inbox, type LocalActivity } from './store.svelte.js';
	import { toast } from './toast.js';

	/** One job in the centre or on `/activity`: what, where it stands, and what you can do. */
	let {
		activity,
		local = false,
		now,
		onnavigate
	}: {
		activity: ActivityView | LocalActivity;
		local?: boolean;
		now: number;
		onnavigate?: () => void;
	} = $props();

	const server = $derived(local ? null : (activity as ActivityView));
	const running = $derived(!isTerminalActivity(activity.status));
	const tone = $derived(toneClass[statusTone[activity.status]]);
	const info = $derived(sourceInfo[local ? 'local' : (activity as ActivityView).source]);
	const detailHref = $derived(
		server
			? `/activity/${encodeURIComponent(server.id)}`
			: ((activity as LocalActivity).href ?? null)
	);
	const summary = $derived(
		server
			? activitySummary(server, now)
			: [
					activity.progress ? `${activity.progress.done} of ${activity.progress.total}` : null,
					activity.error ?? activity.message
				]
					.filter(Boolean)
					.join(' · ') || statusLabel[activity.status]
	);
	const startTimes = $derived(
		server
			? { startedAt: server.startedAt, createdAt: server.createdAt, finishedAt: null }
			: { startedAt: activity.startedAt, createdAt: activity.startedAt as string, finishedAt: null }
	);
	let busy = $state(false);

	async function cancel() {
		if (local) {
			(activity as LocalActivity).cancel?.();
			return;
		}
		busy = true;
		try {
			await inbox.cancel(server!.id);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not stop it.', { record: false });
		} finally {
			busy = false;
		}
	}

	async function toggleFollow() {
		if (!server) return;
		try {
			await inbox.follow(server.id, !server.following);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not change that.', {
				record: false
			});
		}
	}
</script>

<div
	class="group relative rounded-lg px-3 py-2.5 transition-colors hover:bg-muted/50 {inbox.flash ===
	activity.id
		? 'yoal-flash'
		: ''}"
	data-status={activity.status}
>
	<div class="flex items-start gap-3">
		<span
			class="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md ring-1 ring-inset {tone.tile}"
			aria-hidden="true"
		>
			<info.icon
				class="size-3.5 {running && activity.status === 'running' ? 'animate-pulse' : ''}"
			/>
		</span>
		<div class="min-w-0 flex-1 space-y-1.5">
			<div class="flex items-start justify-between gap-2">
				<div class="min-w-0">
					{#if detailHref}
						<!-- eslint-disable svelte/no-navigation-without-resolve -- an activity page or a local job’s own in-app link -->
						<a
							href={detailHref}
							class="line-clamp-2 text-sm leading-snug font-medium hover:underline"
							onclick={() => onnavigate?.()}
						>
							{activity.title}
						</a>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					{:else}
						<p class="line-clamp-2 text-sm leading-snug font-medium">{activity.title}</p>
					{/if}
					<p
						class="mt-0.5 line-clamp-2 text-xs text-pretty {activity.status === 'failed'
							? 'text-destructive'
							: 'text-muted-foreground'}"
					>
						{summary}
					</p>
				</div>
				<span
					class="shrink-0 pt-0.5 font-mono text-[11px] text-muted-foreground tabular-nums"
					title={running ? 'Elapsed' : `Finished ${ago(activity.finishedAt, now)}`}
				>
					{running ? elapsed(startTimes, now) : ago(activity.finishedAt, now)}
				</span>
			</div>
			{#if running}
				<ActivityProgress
					activity={{
						status: activity.status,
						progress: activity.progress,
						steps: server?.steps ?? null
					}}
					compact
				/>
			{/if}
			<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
				<span class="inline-flex items-center gap-1.5">
					<span class="size-1.5 rounded-full {tone.dot}" aria-hidden="true"></span>
					{statusLabel[activity.status]}
				</span>
				<span>{info.label}</span>
				{#if server?.subject?.label}
					<span class="truncate font-mono">{server.subject.label}</span>
				{/if}
				{#if server?.actor.name}
					<span class="truncate">by {server.actor.name}</span>
				{/if}
				<span
					class="ml-auto flex items-center gap-0.5 opacity-100 transition-opacity sm:opacity-0 sm:group-focus-within:opacity-100 sm:group-hover:opacity-100"
				>
					{#if server && running}
						<Button
							variant="ghost"
							size="icon-sm"
							class="size-6"
							onclick={toggleFollow}
							title={server.following
								? 'You will be notified when it finishes. Click to stop.'
								: 'Notify me when done'}
							aria-pressed={server.following}
						>
							{#if server.following}<BellRingIcon class="size-3.5 text-brand" />{:else}<BellIcon
									class="size-3.5"
								/>{/if}
							<span class="sr-only"
								>{server.following ? 'Stop notifying me' : 'Notify me when done'}</span
							>
						</Button>
					{/if}
					{#if running && (server?.cancellable || (local && (activity as LocalActivity).cancel))}
						<Button
							variant="ghost"
							size="icon-sm"
							class="size-6"
							onclick={cancel}
							disabled={busy}
							title="Stop"
						>
							<SquareIcon class="size-3" />
							<span class="sr-only">Stop</span>
						</Button>
					{/if}
					{#if server?.href}
						<Button
							variant="ghost"
							size="icon-sm"
							class="size-6"
							href={server.href}
							onclick={() => onnavigate?.()}
							title="Open where it happens"
						>
							<ExternalLinkIcon class="size-3.5" />
							<span class="sr-only">Open</span>
						</Button>
					{/if}
				</span>
			</div>
		</div>
	</div>
</div>

<style>
	.yoal-flash {
		animation: yoal-flash 1.6s ease-out;
	}
	@keyframes yoal-flash {
		0% {
			background-color: color-mix(in oklab, var(--color-brand, currentColor) 14%, transparent);
		}
		100% {
			background-color: transparent;
		}
	}
</style>
