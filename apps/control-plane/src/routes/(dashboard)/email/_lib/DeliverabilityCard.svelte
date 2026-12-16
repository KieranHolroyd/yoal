<script lang="ts">
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import type { DeliverabilityState, EmailDeliverabilityView } from '@yoal/contracts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.js';
	import CodeBlock from '../../_lib/CodeBlock.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import { formatRelative } from '../../_lib/format.js';

	/**
	 * SPF, DKIM, DMARC, PTR and MX for one domain, pass/warn/fail with the exact record that
	 * fixes each (D417). The loader streams the lookups, so the page renders first.
	 */
	let { report }: { report: Promise<EmailDeliverabilityView | null> } = $props();

	const ICONS = { pass: CircleCheckIcon, warn: CircleAlertIcon, fail: CircleXIcon } as const;
	const TONES: Record<DeliverabilityState, string> = {
		pass: 'text-success',
		warn: 'text-warning',
		fail: 'text-destructive'
	};

	function fixLine(fix: NonNullable<EmailDeliverabilityView['checks'][number]['fix']>): string {
		if (fix.type === 'PTR') return `${fix.name}  PTR  ${fix.value}`;
		if (fix.type === 'MX') return `${fix.name}  MX  ${fix.priority ?? 10} ${fix.value}`;
		return `${fix.name}  TXT  "${fix.value}"`;
	}
</script>

<Panel
	title="Deliverability"
	icon={ShieldCheckIcon}
	description="What receivers check before they trust mail from this domain, looked up in public DNS when the page loads."
	flush
>
	{#await report}
		<div class="space-y-3 p-4">
			{#each [0, 1, 2, 3, 4] as row (row)}<Skeleton class="h-6 w-full" />{/each}
		</div>
	{:then view}
		{#if !view}
			<p class="p-4 text-sm text-muted-foreground">DNS did not answer. Use Check now to try again.</p>
		{:else}
			<ul class="divide-y">
				{#each view.checks as check (check.key)}
					{@const Icon = ICONS[check.state]}
					<li class="space-y-2 px-4 py-3">
						<div class="flex items-start gap-2.5">
							<Icon class="mt-0.5 size-4 shrink-0 {TONES[check.state]}" aria-hidden="true" />
							<div class="min-w-0 flex-1">
								<p class="text-sm font-medium">
									{check.label}
									<span class="sr-only">: {check.state}</span>
								</p>
								<p class="text-sm text-muted-foreground">{check.summary}</p>
								{#if check.found.length > 0 && check.state !== 'pass'}
									<p class="mt-1 truncate font-mono text-xs text-muted-foreground" title={check.found.join('\n')}>
										Found: {check.found.join(' · ')}
									</p>
								{/if}
							</div>
						</div>
						{#if check.fix}
							<div class="pl-6.5">
								<CodeBlock code={fixLine(check.fix)} label="Fix: {check.fix.type} record" lang="text" />
							</div>
						{/if}
						{#if check.fixNote}<p class="pl-6.5 text-xs text-muted-foreground">{check.fixNote}</p>{/if}
					</li>
				{/each}
			</ul>
		{/if}
	{:catch}
		<p class="p-4 text-sm text-muted-foreground">The lookup failed. Use Check now to try again.</p>
	{/await}
	{#snippet footer()}
		{#await report then view}
			{#if view}Looked up {formatRelative(view.checkedAt)}.{/if}
		{/await}
		Records Yoal manages in Cloudflare are fixed by Check now; the rest go in at your DNS host.
	{/snippet}
</Panel>
