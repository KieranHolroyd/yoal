<script lang="ts">
	import BellRingIcon from '@lucide/svelte/icons/bell-ring';
	import MailIcon from '@lucide/svelte/icons/mail';
	import MonitorIcon from '@lucide/svelte/icons/monitor';
	import MoonIcon from '@lucide/svelte/icons/moon';
	import NewspaperIcon from '@lucide/svelte/icons/newspaper';
	import SmartphoneIcon from '@lucide/svelte/icons/smartphone';
	import {
		notificationTopicGroups,
		notificationTopics,
		topicChannelEnabled,
		type NotificationChannel,
		type NotificationPreferences,
		type NotificationTopicGroup,
		type NotificationTopicInfo
	} from '@yoal/contracts';
	import { Button } from '#lib/components/ui/button/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { inbox } from '#lib/inbox/store.svelte.js';
	import { toast } from '#lib/inbox/toast.js';
	import Panel from '../../_lib/Panel.svelte';
	import SettingsHeader from '../_lib/SettingsHeader.svelte';
	import type { PageProps } from './$types';

	/** Per-person notification preferences (docs/NOTIFICATIONS.md §3.4). Saved as you change them. */
	let { data }: PageProps = $props();

	// svelte-ignore state_referenced_locally
	let prefs = $state<NotificationPreferences>(structuredClone(data.preferences));
	let saving = $state(false);
	let saved = $state<string | null>(null);

	const groupLabel: Record<NotificationTopicGroup, string> = {
		jobs: 'Jobs you follow',
		deploys: 'Deploys and pipelines',
		data: 'Databases and backups',
		alerts: 'Alerts',
		platform: 'Platform',
		access: 'Access and organisation'
	};
	const channelInfo: {
		id: NotificationChannel;
		label: string;
		icon: typeof MailIcon;
		available: boolean;
		why: string;
	}[] = $derived([
		{ id: 'inApp', label: 'In app', icon: BellRingIcon, available: true, why: '' },
		{
			id: 'push',
			label: 'Push',
			icon: SmartphoneIcon,
			available: data.channels.push,
			why: 'Web Push is not set up on this install.'
		},
		{
			id: 'email',
			label: 'Email',
			icon: MailIcon,
			available: data.channels.email && data.hasEmail,
			why: data.hasEmail
				? 'Email is not set up on this install.'
				: 'Your account has no email address.'
		}
	]);
	const topics = notificationTopics as readonly NotificationTopicInfo[];

	// Time zones for quiet hours and the digest (D437); the server refuses unknown ones.
	const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
	const supportedZones =
		(Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.(
			'timeZone'
		) ?? [];
	const zones = $derived.by(() => {
		const list = ['UTC', ...supportedZones.filter((zone) => zone !== 'UTC')];
		for (const zone of [browserZone, prefs.quietHours?.timezone, prefs.digest?.timezone])
			if (zone && !list.includes(zone)) list.push(zone);
		return list;
	});
	const hours = Array.from({ length: 24 }, (_, hour) => hour);
	const digestAvailable = $derived(data.channels.email && data.hasEmail);
	const digestTopics = $derived(
		topics.filter(
			(topic) =>
				topicChannelEnabled(prefs, topic.id, 'inApp') &&
				!topicChannelEnabled(prefs, topic.id, 'push') &&
				!topicChannelEnabled(prefs, topic.id, 'email')
		).length
	);

	async function save(message = 'Saved') {
		saving = true;
		try {
			const response = await fetch('/api/v1/notifications/preferences', {
				method: 'PUT',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(prefs)
			});
			const body = await response.json().catch(() => ({}));
			if (!response.ok) throw new Error(body.message ?? 'Could not save.');
			prefs = body.preferences;
			inbox.preferences = { desktop: prefs.desktop };
			saved = message;
			setTimeout(() => (saved = null), 2000);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : 'Could not save.', { record: false });
		} finally {
			saving = false;
		}
	}

	function setChannel(topic: NotificationTopicInfo, channel: NotificationChannel, on: boolean) {
		prefs.topics = {
			...prefs.topics,
			[topic.id]: { ...(prefs.topics[topic.id] ?? {}), [channel]: on }
		};
		void save();
	}

	function setQuiet(enabled: boolean) {
		prefs.quietHours = enabled
			? {
					enabled: true,
					start: prefs.quietHours?.start ?? '22:00',
					end: prefs.quietHours?.end ?? '07:00',
					timezone: prefs.quietHours?.timezone ?? browserZone
				}
			: prefs.quietHours
				? { ...prefs.quietHours, enabled: false }
				: null;
		void save();
	}

	function setQuietZone(zone: string) {
		if (!prefs.quietHours) return;
		prefs.quietHours = { ...prefs.quietHours, timezone: zone };
		void save();
	}

	function setDigest(change: Partial<NonNullable<NotificationPreferences['digest']>>) {
		prefs.digest = {
			enabled: prefs.digest?.enabled ?? false,
			hour: prefs.digest?.hour ?? 8,
			timezone: prefs.digest?.timezone ?? prefs.quietHours?.timezone ?? browserZone,
			...change
		};
		void save();
	}

	async function setDesktop(on: boolean) {
		prefs.desktop = on;
		if (on) {
			const permission = await inbox.askDesktopPermission();
			if (permission === 'denied')
				toast.warning(
					'Your browser blocks notifications from this site. Allow them in the site settings first.',
					{ record: false }
				);
		}
		void save();
	}

	function reset() {
		prefs.topics = {};
		void save('Reset to defaults');
	}
</script>

<svelte:head>
	<title>Notification preferences · Settings · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<SettingsHeader id="notification-preferences">
		{#snippet actions()}
			<span class="text-xs text-muted-foreground" aria-live="polite"
				>{saving ? 'Saving…' : (saved ?? '')}</span
			>
			<Button variant="outline" size="sm" onclick={reset}>Reset to defaults</Button>
		{/snippet}
	</SettingsHeader>

	<Panel title="Topics" flush>
		<div class="overflow-x-auto">
			<table class="w-full text-sm">
				<thead>
					<tr class="border-b text-xs text-muted-foreground">
						<th class="px-4 py-2 text-left font-medium">Event</th>
						{#each channelInfo as channel (channel.id)}
							<th
								class="w-24 px-2 py-2 text-center font-medium"
								title={channel.available ? '' : channel.why}
							>
								<span
									class="inline-flex items-center gap-1.5 {channel.available ? '' : 'opacity-50'}"
									><channel.icon class="size-3.5" />{channel.label}</span
								>
							</th>
						{/each}
					</tr>
				</thead>
				{#each notificationTopicGroups as group (group)}
					<tbody>
						<tr
							><td
								colspan="4"
								class="bg-muted/30 px-4 py-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
								>{groupLabel[group]}</td
							></tr
						>
						{#each topics.filter((t) => t.group === group) as topic (topic.id)}
							<tr class="border-b last:border-b-0">
								<td class="px-4 py-2.5">
									<p class="font-medium">
										{topic.label}{#if topic.required}<span
												class="ml-2 text-xs font-normal text-muted-foreground">always in app</span
											>{/if}
									</p>
									<p class="text-xs text-muted-foreground">{topic.description}</p>
								</td>
								{#each channelInfo as channel (channel.id)}
									{@const locked = (channel.id === 'inApp' && topic.required) || !channel.available}
									<td class="px-2 py-2.5 text-center">
										<Switch
											checked={channel.available &&
												topicChannelEnabled(prefs, topic.id, channel.id)}
											disabled={locked}
											onCheckedChange={(on) => setChannel(topic, channel.id, on)}
											aria-label="{topic.label}: {channel.label}"
										/>
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				{/each}
			</table>
		</div>
	</Panel>

	<div class="grid gap-6 md:grid-cols-2">
		<Panel title="In this browser" icon={MonitorIcon}>
			<div class="space-y-4">
				<label class="flex items-start justify-between gap-4">
					<span>
						<span class="block text-sm font-medium">Desktop notifications</span>
						<span class="block text-xs text-muted-foreground"
							>When the dashboard is open in a background tab, show notifications and finished jobs
							you follow as system notifications.</span
						>
					</span>
					<Switch checked={prefs.desktop} onCheckedChange={setDesktop} />
				</label>
				<label class="flex items-start justify-between gap-4">
					<span>
						<span class="block text-sm font-medium">Follow jobs I start</span>
						<span class="block text-xs text-muted-foreground"
							>Anything you start (a deploy, a backup, a mass action) tells you when it finishes.
							Turn off to follow jobs one by one.</span
						>
					</span>
					<Switch
						checked={prefs.followOwn}
						onCheckedChange={(on) => {
							prefs.followOwn = on;
							void save();
						}}
					/>
				</label>
			</div>
		</Panel>

		<Panel title="Quiet hours" icon={MoonIcon}>
			<div class="space-y-4">
				<label class="flex items-start justify-between gap-4">
					<span>
						<span class="block text-sm font-medium">Hold push and email</span>
						<span class="block text-xs text-muted-foreground"
							>Push is skipped and email waits, then goes as one message when they end. Everything
							still lands in the bell, and critical notifications always go through.</span
						>
					</span>
					<Switch checked={prefs.quietHours?.enabled ?? false} onCheckedChange={setQuiet} />
				</label>
				{#if prefs.quietHours?.enabled}
					<div class="flex flex-wrap items-end gap-3 text-sm">
						<label class="space-y-1">
							<span class="block text-xs text-muted-foreground">From</span>
							<Input
								type="time"
								class="h-8 w-28"
								bind:value={prefs.quietHours.start}
								onchange={() => save()}
							/>
						</label>
						<label class="space-y-1">
							<span class="block text-xs text-muted-foreground">Until</span>
							<Input
								type="time"
								class="h-8 w-28"
								bind:value={prefs.quietHours.end}
								onchange={() => save()}
							/>
						</label>
						<label class="space-y-1">
							<span class="block text-xs text-muted-foreground">Time zone</span>
							<NativeSelect.Root
								class="h-8 w-56"
								value={prefs.quietHours.timezone}
								onchange={(event) => setQuietZone((event.currentTarget as HTMLSelectElement).value)}
							>
								{#each zones as zone (zone)}
									<NativeSelect.Option value={zone}>{zone}</NativeSelect.Option>
								{/each}
							</NativeSelect.Root>
						</label>
					</div>
				{/if}
			</div>
		</Panel>

		<Panel title="Daily digest" icon={NewspaperIcon}>
			<div class="space-y-4">
				<label class="flex items-start justify-between gap-4">
					<span>
						<span class="block text-sm font-medium">Email me a daily digest</span>
						<span class="block text-xs text-muted-foreground"
							>{#if digestAvailable}One email a day listing what is still unread from topics you get
								neither by push nor email ({digestTopics} of {topics.length} topics now). Nothing to list,
								no email.{:else if data.hasEmail}Email is not set up on this install.{:else}Your
								account has no email address.{/if}</span
						>
					</span>
					<Switch
						checked={digestAvailable && (prefs.digest?.enabled ?? false)}
						disabled={!digestAvailable}
						onCheckedChange={(on) => setDigest({ enabled: on })}
					/>
				</label>
				{#if digestAvailable && prefs.digest?.enabled}
					<div class="flex flex-wrap items-end gap-3 text-sm">
						<label class="space-y-1">
							<span class="block text-xs text-muted-foreground">At</span>
							<NativeSelect.Root
								class="h-8 w-28"
								value={String(prefs.digest.hour)}
								onchange={(event) =>
									setDigest({ hour: Number((event.currentTarget as HTMLSelectElement).value) })}
							>
								{#each hours as hour (hour)}
									<NativeSelect.Option value={String(hour)}
										>{String(hour).padStart(2, '0')}:00</NativeSelect.Option
									>
								{/each}
							</NativeSelect.Root>
						</label>
						<label class="space-y-1">
							<span class="block text-xs text-muted-foreground">Time zone</span>
							<NativeSelect.Root
								class="h-8 w-56"
								value={prefs.digest.timezone}
								onchange={(event) =>
									setDigest({ timezone: (event.currentTarget as HTMLSelectElement).value })}
							>
								{#each zones as zone (zone)}
									<NativeSelect.Option value={zone}>{zone}</NativeSelect.Option>
								{/each}
							</NativeSelect.Root>
						</label>
					</div>
				{/if}
			</div>
		</Panel>
	</div>
</div>
