<script lang="ts">
	import { goto, invalidate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import BuildingIcon from '@lucide/svelte/icons/building-2';
	import GlobeIcon from '@lucide/svelte/icons/globe';
	import MailOpenIcon from '@lucide/svelte/icons/mail-open';
	import RefreshCwIcon from '@lucide/svelte/icons/refresh-cw';
	import SearchIcon from '@lucide/svelte/icons/search';
	import SendIcon from '@lucide/svelte/icons/send';
	import ServerIcon from '@lucide/svelte/icons/server';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import TriangleAlertIcon from '@lucide/svelte/icons/triangle-alert';
	import AtSignIcon from '@lucide/svelte/icons/at-sign';
	import {
		emailAddressDiagnosisText,
		emailDiagnosisText,
		type EmailVerdict
	} from '@yoal/contracts';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import { formatRelative } from '../../_lib/format.js';
	import CheckList from './CheckList.svelte';
	import { VERDICTS } from './checks.js';
	import type { PageProps } from './$types';

	/**
	 * Email → Troubleshoot (docs/EMAIL.md §9.1): why mail doesn't arrive, answered without a
	 * terminal. One address at a time at the top, everything that can be checked by itself below.
	 */
	let { data }: PageProps = $props();

	const ICONS: Record<string, typeof GlobeIcon> = {
		server: ServerIcon,
		organisation: BuildingIcon,
		addresses: AtSignIcon
	};
	const base = resolve('/(dashboard)/email/troubleshoot');

	let address = $state('');
	$effect.pre(() => {
		address = data.address;
	});

	let checking = $state(false);
	async function again() {
		checking = true;
		try {
			await invalidate('yoal:email-troubleshoot');
			await Promise.all([data.overall, data.single]);
		} finally {
			checking = false;
		}
	}

	function checkAddress(event: SubmitEvent) {
		event.preventDefault();
		const value = address.trim();
		if (value === data.address && value) return void again();
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved route, only the query changes
		void goto(value ? `${base}?address=${encodeURIComponent(value)}` : base, { reset: false });
	}
</script>

<svelte:head>
	<title>Troubleshoot · Email · Yoal</title>
</svelte:head>

{#snippet verdict(title: string, icon: typeof GlobeIcon, value: EmailVerdict)}
	{@const Icon = icon}
	<div class="flex items-start gap-3 rounded-lg border bg-card p-4">
		<Icon class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
		<div class="min-w-0 flex-1">
			<p class="text-sm font-medium">{title}</p>
			<p class="text-sm text-muted-foreground">{value.summary}</p>
		</div>
		<StatusBadge
			status={value.state}
			label={VERDICTS[value.state].label}
			tone={VERDICTS[value.state].tone}
		/>
	</div>
{/snippet}

{#snippet loading(rows: number)}
	<div class="space-y-3 p-4" role="status" aria-label="Checking">
		{#each Array.from({ length: rows }, (_, row) => row) as row (row)}
			<Skeleton class="h-6 w-full" />
		{/each}
	</div>
{/snippet}

<div class="space-y-6">
	<PageHeader
		target="page.email.troubleshoot"
		eyebrow="Email"
		title="Troubleshoot"
		description="Find out why mail doesn't arrive. Yoal checks the mail server, your domains and your addresses, and says what to fix. It sends nothing and changes nothing."
	>
		{#if !data.denied}
			<Button variant="outline" onclick={again} disabled={checking}>
				{#if checking}<Spinner />{:else}<RefreshCwIcon />{/if}Check again
			</Button>
		{/if}
	</PageHeader>

	{#if data.denied}
		<EmptyState
			icon={ShieldAlertIcon}
			title="Email checks are not visible"
			description="This account does not have the email:read permission."
		/>
	{:else}
		<Panel
			title="Check one address"
			icon={SearchIcon}
			description="Your own address, if mail to it is missing. Or the address of somebody who didn't get your mail."
		>
			<form
				method="GET"
				action={base}
				class="flex flex-wrap items-end gap-2"
				onsubmit={checkAddress}
			>
				<Field.Field class="min-w-0 flex-1 basis-64">
					<Field.Label for="troubleshoot-address">Email address</Field.Label>
					<Input
						id="troubleshoot-address"
						name="address"
						type="email"
						bind:value={address}
						placeholder="support@example.com"
						autocomplete="off"
						spellcheck="false"
					/>
				</Field.Field>
				<Button type="submit"><SearchIcon />Check</Button>
			</form>
		</Panel>

		{#if data.single}
			{#key data.address}
				{#await data.single}
					<Panel title={data.address} icon={AtSignIcon} flush>{@render loading(4)}</Panel>
				{:then { report, error }}
					{#if !report}
						<Notice tone="warning" title="That address could not be checked">{error}</Notice>
					{:else}
						{#if report.receiving}
							<Panel
								title="Mail to {report.address}"
								icon={MailOpenIcon}
								description="The way in, step by step. The first problem is the one to fix."
								flush
							>
								{#snippet actions()}
									<CopyButton
										value={emailAddressDiagnosisText(report)}
										label="Copy report"
										variant="outline"
										size="sm"
									/>
								{/snippet}
								<CheckList checks={report.receiving} open />
							</Panel>
						{/if}
						<Panel
							title="Mail you send to {report.address}"
							icon={SendIcon}
							description="Whether your apps can reach this address, and what happened last time."
							flush
						>
							{#snippet actions()}
								{#if !report.receiving}
									<CopyButton
										value={emailAddressDiagnosisText(report)}
										label="Copy report"
										variant="outline"
										size="sm"
									/>
								{/if}
							{/snippet}
							<CheckList checks={report.sending} open />
						</Panel>
					{/if}
				{/await}
			{/key}
		{/if}

		{#await data.overall}
			<div class="grid gap-4 md:grid-cols-2">
				<Skeleton class="h-20" />
				<Skeleton class="h-20" />
			</div>
			<Panel title="Mail server" icon={ServerIcon} flush>{@render loading(5)}</Panel>
		{:then overall}
			{#if !overall?.report}
				<Notice tone="warning" title="The checks could not be run">{overall?.error}</Notice>
			{:else}
				{@const report = overall.report}
				<div class="grid gap-4 md:grid-cols-2">
					{@render verdict('Receiving', MailOpenIcon, report.receiving)}
					{@render verdict('Sending', SendIcon, report.sending)}
				</div>

				{#if report.problems.length > 0}
					<Panel
						title="Mail that didn't get through"
						icon={TriangleAlertIcon}
						description="From the last {report.problemDays} days, grouped by what went wrong."
						flush
					>
						<ul class="divide-y">
							{#each report.problems as problem (problem.title)}
								<li class="space-y-2 px-4 py-3">
									<div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
										<p class="text-sm font-medium">{problem.title}</p>
										<p class="text-xs text-muted-foreground">
											{problem.count}
											{problem.count === 1 ? 'recipient' : 'recipients'}, last {formatRelative(
												problem.lastAt
											)}
										</p>
									</div>
									<p class="text-sm text-pretty text-muted-foreground">{problem.explanation}</p>
									<p class="text-sm text-pretty">
										<span class="font-medium">What to do:</span>
										{problem.fix}
									</p>
									<p class="text-xs break-words text-muted-foreground">
										Latest:
										<a
											href={resolve('/(dashboard)/email/activity/[id]', {
												id: problem.example.messageId
											})}
											class="font-medium underline underline-offset-4">{problem.example.address}</a
										>
										{#if problem.example.response}
											<span class="font-mono break-all">{problem.example.response}</span>
										{/if}
									</p>
								</li>
							{/each}
						</ul>
					</Panel>
				{/if}

				{#each report.groups as group (group.id)}
					<Panel
						title={group.title}
						icon={ICONS[group.id] ?? GlobeIcon}
						description={group.description}
						flush
					>
						<CheckList checks={group.checks} />
					</Panel>
				{/each}

				<div
					class="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground"
				>
					<p>
						Checked {formatRelative(report.checkedAt)}. Still stuck? Send the report to whoever
						helps you. It contains your domains and addresses, but no messages or passwords.
					</p>
					<CopyButton
						value={emailDiagnosisText(report)}
						label="Copy report"
						variant="outline"
						size="sm"
					/>
				</div>
			{/if}
		{/await}
	{/if}
</div>
