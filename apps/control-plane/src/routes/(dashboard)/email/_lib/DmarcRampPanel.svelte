<script lang="ts">
	import TrendingUpIcon from '@lucide/svelte/icons/trending-up';
	import { dmarcRampStages, type EmailDeliverabilityView, type EmailDmarcRampView } from '@yoal/contracts';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as InputGroup from '#lib/components/ui/input-group/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import CodeBlock from '../../_lib/CodeBlock.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import { formatDate } from '../../_lib/format.js';

	/** The staged DMARC ramp (D418): monitor, then quarantine 25%, 50% and 100%. */
	let {
		domain,
		ramp,
		report,
		canUpdate
	}: {
		domain: string;
		ramp: EmailDmarcRampView | null;
		report: Promise<EmailDeliverabilityView | null>;
		canUpdate: boolean;
	} = $props();

	let days = $state(7);
	let busy = $state(false);

	async function start() {
		busy = true;
		await runAction('?/startRamp', { days: String(days) });
		busy = false;
	}

	function stop() {
		askConfirm({
			title: `Stop the DMARC ramp for ${domain}?`,
			description: 'The ramp stops where it is and the published DMARC record stays as it is. You can start again later from monitoring.',
			confirmLabel: 'Stop ramp',
			action: '?/stopRamp'
		});
	}
</script>

<Panel
	title="DMARC ramp"
	icon={TrendingUpIcon}
	description="Moves the DMARC policy from monitoring to quarantine in steps, and only while SPF and DKIM pass, so your own mail is never held back."
>
	<ol class="mb-4 grid gap-2 sm:grid-cols-4">
		{#each dmarcRampStages as stage, index (index)}
			{@const done = ramp !== null && index < ramp.stage}
			{@const current = ramp !== null && index === ramp.stage}
			<li
				class="rounded-md border px-3 py-2 text-xs {current
					? 'border-primary bg-primary/5 font-medium'
					: done
						? 'text-muted-foreground line-through decoration-muted-foreground/50'
						: 'text-muted-foreground'}"
				aria-current={current ? 'step' : undefined}
			>
				<span class="block font-mono text-[11px] text-muted-foreground">Stage {index + 1}</span>
				{stage.label}
			</li>
		{/each}
	</ol>

	{#if ramp}
		{#await report then view}
			{#if view?.rampWaiting}
				<Notice tone="warning" title="Holding at {ramp.label}" class="mb-3">{view.rampWaiting}</Notice>
			{/if}
		{/await}
		<p class="mb-3 text-sm text-muted-foreground">
			{#if ramp.complete}
				The ramp is complete: failing mail is quarantined. Moving to <code class="font-mono">p=reject</code> is up to you.
			{:else}
				At <strong class="text-foreground">{ramp.label}</strong>{#if ramp.stageAt} since {formatDate(ramp.stageAt)}{/if}.
				{#if ramp.nextStageAt}The next stage is due {formatDate(ramp.nextStageAt)} ({ramp.days} days a stage); Yoal checks daily.{/if}
			{/if}
		</p>
		<CodeBlock code={`_dmarc.${domain}  TXT  "${ramp.record}"`} label="This stage's record" lang="text" />
		{#if canUpdate}
			<div class="mt-3 flex justify-end">
				<Button variant="outline" size="sm" onclick={stop}>Stop ramp</Button>
			</div>
		{/if}
	{:else if canUpdate}
		<div class="flex flex-wrap items-end gap-3">
			<Field.Field class="w-40">
				<Field.Label for="ramp-days">Days per stage</Field.Label>
				<InputGroup.Root>
					<InputGroup.Input id="ramp-days" type="number" min={1} max={60} bind:value={days} class="font-mono text-sm" />
					<InputGroup.Addon align="inline-end"><InputGroup.Text class="text-xs">days</InputGroup.Text></InputGroup.Addon>
				</InputGroup.Root>
			</Field.Field>
			<Button onclick={start} disabled={busy || !(days >= 1 && days <= 60)}>
				{#if busy}<Spinner />{/if}Start ramp
			</Button>
		</div>
		<p class="mt-2 text-xs text-muted-foreground">
			When Yoal wrote this domain's DMARC record in Cloudflare it updates it at each stage; otherwise each stage shows
			the record to publish, and the ramp waits until it is live.
		</p>
	{:else}
		<p class="text-sm text-muted-foreground">The ramp is off.</p>
	{/if}
</Panel>
