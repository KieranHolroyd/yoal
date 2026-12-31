<script lang="ts">
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import CircleCheckIcon from '@lucide/svelte/icons/circle-check';
	import CircleHelpIcon from '@lucide/svelte/icons/circle-help';
	import CircleXIcon from '@lucide/svelte/icons/circle-x';
	import InfoIcon from '@lucide/svelte/icons/info';
	import type { EmailCheck, EmailCheckState } from '@yoal/contracts';
	import CodeBlock from '../../_lib/CodeBlock.svelte';
	import CopyValue from '../../_lib/service/CopyValue.svelte';

	/** One check: what was found, the evidence, and how to fix it. */
	let { check }: { check: EmailCheck } = $props();

	const LOOK: Record<EmailCheckState, { icon: typeof InfoIcon; tone: string; word: string }> = {
		pass: { icon: CircleCheckIcon, tone: 'text-success', word: 'OK' },
		warn: { icon: CircleAlertIcon, tone: 'text-warning', word: 'Needs a look' },
		fail: { icon: CircleXIcon, tone: 'text-destructive', word: 'Problem' },
		unknown: { icon: CircleHelpIcon, tone: 'text-muted-foreground', word: 'Not checked' },
		info: { icon: InfoIcon, tone: 'text-muted-foreground', word: 'Good to know' }
	};
	const look = $derived(LOOK[check.state]);
	const passed = $derived(check.state === 'pass');
</script>

<li class="flex items-start gap-2.5 px-4 py-3">
	<look.icon class="mt-0.5 size-4 shrink-0 {look.tone}" aria-hidden="true" />
	<div class="min-w-0 flex-1 space-y-2">
		<div>
			<p class="text-sm font-medium break-words">
				{check.label}<span class="sr-only">: {look.word}</span>
			</p>
			<p class="text-sm text-pretty break-words text-muted-foreground">{check.summary}</p>
			{#if check.evidence && !passed}
				<p class="mt-1 font-mono text-xs break-all whitespace-pre-line text-muted-foreground">
					{check.evidence}
				</p>
			{/if}
		</div>
		{#if check.fix && !passed}
			<p class="text-sm text-pretty">
				<span class="font-medium">What to do:</span>
				{check.fix}
			</p>
		{/if}
		{#if check.record}
			{@const record = check.record}
			<!-- Name and value apart: DNS hosts ask for them in separate boxes. -->
			<dl
				class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5 rounded-lg border bg-muted/30 px-3 py-2.5 text-xs"
			>
				<dt class="text-muted-foreground">Type</dt>
				<dd class="font-mono">{record.type}</dd>
				<dt class="text-muted-foreground">{record.type === 'PTR' ? 'Address' : 'Name'}</dt>
				<dd class="flex min-w-0"><CopyValue value={record.name} label="record name" /></dd>
				{#if record.priority !== undefined}
					<dt class="text-muted-foreground">Priority</dt>
					<dd class="font-mono">{record.priority}</dd>
				{/if}
				<dt class="text-muted-foreground">Value</dt>
				<dd class="flex min-w-0"><CopyValue value={record.value} label="record value" /></dd>
			</dl>
		{/if}
		{#if check.command}
			<CodeBlock code={check.command} label="On the mail server's machine" lang="shell" />
		{/if}
		{#if check.link && !passed}
			<!-- eslint-disable svelte/no-navigation-without-resolve -- a dashboard path from the report -->
			<a
				href={check.link.href}
				class="inline-flex items-center gap-1 text-sm font-medium underline-offset-4 hover:underline"
				>{check.link.label}<ArrowRightIcon class="size-3.5" aria-hidden="true" /></a
			>
			<!-- eslint-enable svelte/no-navigation-without-resolve -->
		{/if}
	</div>
</li>
