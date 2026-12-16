<script lang="ts">
	import type { FleetDoctorReport, FleetDoctorStatus } from '@yoal/contracts';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Card from '#lib/components/ui/card/index.js';

	/**
	 * The fleet doctor's summary (D440): one line per area with its worst status, then the failures
	 * and warnings with their fix and the page that fixes them. Everything here only reads; the
	 * full report is `yoal doctor` or `GET /api/v1/doctor`.
	 */
	let { report, limit = 6 }: { report: FleetDoctorReport | null; limit?: number } = $props();

	const variant = (status: FleetDoctorStatus) =>
		status === 'fail' ? 'danger' : status === 'warn' ? 'warning' : 'success';
	const word = (status: FleetDoctorStatus) =>
		status === 'fail' ? 'Fail' : status === 'warn' ? 'Warn' : 'OK';
	const problems = $derived((report?.checks ?? []).filter((check) => check.status !== 'pass'));
	let showAll = $state(false);
	const shown = $derived(showAll ? problems : problems.slice(0, limit));
</script>

<Card.Root>
	<Card.Header>
		<Card.Title class="flex flex-wrap items-center gap-2">
			Fleet health
			{#if report}
				<Badge variant={report.ok ? (report.counts.warn > 0 ? 'warning' : 'success') : 'danger'}>
					{report.ok
						? report.counts.warn > 0
							? 'Healthy, with warnings'
							: 'Healthy'
						: 'Needs attention'}
				</Badge>
			{/if}
		</Card.Title>
		<Card.Description>
			The doctor's checks across the fleet: heartbeats, high availability, drains, updates, each
			node's Caddy, certificates, backups, disks and the overlay mesh. It only reads; <code
				class="font-mono text-xs">yoal doctor</code
			>
			prints the same report.
		</Card.Description>
	</Card.Header>
	<Card.Content class="flex flex-col gap-4">
		{#if !report}
			<p class="text-sm text-muted-foreground">The doctor is for platform operators and admins.</p>
		{:else}
			<ul class="grid gap-2 sm:grid-cols-2 lg:grid-cols-3" aria-label="Health by area">
				{#each report.areas as area (area.area)}
					<li>
						<!-- eslint-disable svelte/no-navigation-without-resolve -- server-provided dashboard path -->
						<a
							href={area.href}
							class="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm hover:bg-muted/50"
						>
							<span class="truncate">{area.label}</span>
							<span class="flex items-center gap-1.5 text-xs text-muted-foreground tabular-nums">
								{#if area.counts.fail > 0}<span>{area.counts.fail} fail</span>{/if}
								{#if area.counts.warn > 0}<span>{area.counts.warn} warn</span>{/if}
								<Badge variant={variant(area.status)}>{word(area.status)}</Badge>
							</span>
						</a>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					</li>
				{/each}
			</ul>

			{#if problems.length === 0}
				<p class="text-sm text-muted-foreground">
					{report.counts.pass} checks pass. Nothing needs doing.
				</p>
			{:else}
				<ul class="flex flex-col divide-y rounded-lg border">
					{#each shown as check, index (`${check.area}:${check.id}:${check.subject?.id ?? ''}:${index}`)}
						<li class="flex flex-col gap-1 p-3 text-sm">
							<div class="flex flex-wrap items-center gap-2">
								<Badge variant={variant(check.status)}>{word(check.status)}</Badge>
								<span class="font-medium">{check.title}</span>
							</div>
							{#each check.evidence.slice(0, 2) as fact, factIndex (factIndex)}
								<p class="text-xs text-muted-foreground">{fact}</p>
							{/each}
							{#if check.fix}
								<p class="text-xs">
									<span class="text-muted-foreground">Fix:</span>
									{#if check.fix.kind === 'command' || check.fix.kind === 'env'}
										<code class="font-mono">{check.fix.value}</code>
									{:else}
										{check.fix.value}
									{/if}
								</p>
							{/if}
							<!-- eslint-disable svelte/no-navigation-without-resolve -- server-provided dashboard path -->
							<a class="text-xs underline underline-offset-4" href={check.href}
								>Open the page that fixes it</a
							>
							<!-- eslint-enable svelte/no-navigation-without-resolve -->
						</li>
					{/each}
				</ul>
				{#if problems.length > limit}
					<button
						type="button"
						class="self-start text-xs underline underline-offset-4"
						onclick={() => (showAll = !showAll)}
					>
						{showAll ? 'Show fewer' : `Show all ${problems.length} problems`}
					</button>
				{/if}
			{/if}
			<p class="text-xs text-muted-foreground">
				Checked {new Date(report.generatedAt).toLocaleString()}.
			</p>
		{/if}
	</Card.Content>
</Card.Root>
