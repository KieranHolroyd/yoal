<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import InfoIcon from '@lucide/svelte/icons/info';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import {
		isTerminalActivity,
		type PlatformConfigOutcome,
		type PlatformConfigStatus
	} from '@yoal/contracts';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import ActivityProgress from '#lib/inbox/ActivityProgress.svelte';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { formatDateTime } from '../_lib/format.js';

	type StatusView = PlatformConfigStatus & { stale: boolean };

	/**
	 * Progress and result of a platform-settings change. The change runs as a `platform-config`
	 * activity (docs/NOTIFICATIONS.md §5.2), so its progress arrives over the notification centre's
	 * stream, survives the control plane restarting, and the person who asked is notified when it
	 * ends even if they left this page. Only shows a finished result for the sections this page owns.
	 */
	let {
		status,
		pending,
		inFlight,
		sections,
		availability,
		restartPending = false
	}: {
		status: StatusView | null;
		pending: boolean;
		inFlight: boolean;
		/** Which results to show here: configure sections and/or `backups` / `restore-drill` actions. */
		sections: string[];
		availability: 'local' | 'unmanaged' | 'not-enabled' | 'ready';
		/** Dev server: settings were saved after it started. */
		restartPending?: boolean;
	} = $props();

	/** The change running now, from the notification centre (any section: one helper runs at a time). */
	const run = $derived(
		inbox.active.find((a) => a.source === 'platform-config' && !isTerminalActivity(a.status)) ??
			null
	);
	const ours = $derived(Boolean(run?.subject && sections.includes(run.subject.id)));
	const busy = $derived(Boolean(run) || inFlight);
	const reconnecting = $derived(
		busy && (inbox.state === 'connecting' || inbox.state === 'offline')
	);

	// Reload the page's data once the change ends, so the form shows what is now applied.
	$effect(() => {
		const id = run?.id;
		if (!id) return;
		return inbox.watch(id, (activity) => {
			if (isTerminalActivity(activity.status)) void invalidateAll();
		});
	});

	const view = $derived({ status, pending, inFlight: busy });
	const relevant = $derived(
		view.status && sections.includes(view.status.section ?? view.status.action) ? view.status : null
	);

	const finished: Record<
		PlatformConfigOutcome,
		{ variant: 'success' | 'warning' | 'destructive' | 'info'; title: string }
	> = {
		applied: { variant: 'success', title: 'Applied' },
		unchanged: { variant: 'info', title: 'No change' },
		reverted: { variant: 'warning', title: 'Reverted' },
		rejected: { variant: 'destructive', title: 'Not applied' },
		error: { variant: 'destructive', title: 'Failed' }
	};
	const icons = {
		success: CircleCheckIcon,
		warning: TriangleAlertIcon,
		destructive: CircleAlertIcon,
		info: InfoIcon
	};
	/** Results older than a day are history, not news. */
	const recent = $derived(
		relevant?.finishedAt ? Date.now() - Date.parse(relevant.finishedAt) < 86_400_000 : false
	);
</script>

{#if availability === 'local' && restartPending}
	<Alert.Root variant="warning">
		<TriangleAlertIcon />
		<Alert.Title>Restart the dev server to apply</Alert.Title>
		<Alert.Description>
			The new settings are saved in <code>.data/platform-settings.json</code>, but this server still
			uses the ones it started with. Stop <code>bun run dev</code> and start it again.
		</Alert.Description>
	</Alert.Root>
{:else if availability === 'local'}
	<Alert.Root variant="info">
		<InfoIcon />
		<Alert.Title>Local development server</Alert.Title>
		<Alert.Description>
			Settings saved here go to <code>.data/platform-settings.json</code> (gitignored) and override
			your shell environment after a dev-server restart. On an installed server they are written to
			<code>/etc/yoal/yoal.env</code> instead.
		</Alert.Description>
	</Alert.Root>
{:else if availability === 'unmanaged'}
	<Alert.Root variant="info">
		<InfoIcon />
		<Alert.Title>Not an installed release</Alert.Title>
		<Alert.Description>
			This production build is not running from an installed release, so these settings come from
			its environment and cannot be changed here. Hosts installed with <code>install.sh</code> can change
			them from this page.
		</Alert.Description>
	</Alert.Root>
{:else if availability === 'not-enabled'}
	<Alert.Root variant="warning">
		<TriangleAlertIcon />
		<Alert.Title>Not enabled on this host yet</Alert.Title>
		<Alert.Description>
			Run <code>sudo yoal-update-self check</code> on the server once. It installs the small root helper
			that applies settings from this page; nothing else changes.
		</Alert.Description>
	</Alert.Root>
{/if}

{#if view.inFlight}
	<Alert.Root variant="info" aria-live="polite">
		<Spinner />
		<Alert.Title>
			{run && !ours ? `${run.title} is running` : 'Applying…'}
		</Alert.Title>
		<Alert.Description class="w-full space-y-2">
			<span class="block">
				{run?.message ??
					(status?.running && !status.stale
						? status.message
						: 'Queued — the server picks it up in a moment.')}
			</span>
			{#if run}
				<ActivityProgress activity={run} />
				<!-- eslint-disable svelte/no-navigation-without-resolve -- the activity page for an id -->
				<a href="/activity/{run.id}" class="text-xs underline underline-offset-4">Details</a>
				<!-- eslint-enable svelte/no-navigation-without-resolve -->
			{/if}
			{#if reconnecting}<span class="block text-xs opacity-80"
					>The control plane is restarting; reconnecting…</span
				>{/if}
		</Alert.Description>
	</Alert.Root>
{:else if view.status?.stale && relevant}
	<Alert.Root variant="warning">
		<TriangleAlertIcon />
		<Alert.Title>The last change stopped reporting</Alert.Title>
		<Alert.Description>
			It last said “{view.status.message}” at {formatDateTime(view.status.updatedAt)}. Check
			<code>journalctl -u yoal-platform-config</code> on the server. You can try again.
		</Alert.Description>
	</Alert.Root>
{:else if relevant?.outcome && recent}
	{@const shown = finished[relevant.outcome]}
	{@const Icon = icons[shown.variant]}
	<Alert.Root variant={shown.variant}>
		<Icon />
		<Alert.Title>{shown.title}</Alert.Title>
		<Alert.Description>
			{relevant.message}
			<span class="block text-xs opacity-80"
				>{formatDateTime(relevant.finishedAt ?? relevant.updatedAt)}</span
			>
		</Alert.Description>
	</Alert.Root>
{/if}
