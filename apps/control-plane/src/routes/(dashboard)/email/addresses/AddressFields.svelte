<script lang="ts">
	import { EMAIL_INBOUND_LIMITS } from '@yoal/contracts';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import { Switch } from '#lib/components/ui/switch/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';

	/** What happens to an address's mail: the fields the add and edit dialogs share. */
	let {
		prefix,
		keep = true,
		forwardTo = [],
		description = '',
		canForward,
		errors
	}: {
		/** Keeps the ids of the two dialogs apart. */
		prefix: string;
		keep?: boolean;
		forwardTo?: string[];
		description?: string;
		/** Adding a forward is a way to read the mail, so it needs `email:inbox`. */
		canForward: boolean;
		errors: Record<string, string>;
	} = $props();
</script>

<Field.Field orientation="horizontal">
	<Field.Content>
		<Field.Label for="{prefix}-keep">Keep in the inbox</Field.Label>
		<Field.Description>
			Stored encrypted for {EMAIL_INBOUND_LIMITS.retentionDays} days, to read here.
		</Field.Description>
	</Field.Content>
	<Switch id="{prefix}-keep" name="keep" checked={keep} />
</Field.Field>
<Field.Field data-invalid={errors.forwardTo ? true : undefined}>
	<Field.Label for="{prefix}-forward">Forward to</Field.Label>
	<Textarea
		id="{prefix}-forward"
		name="forwardTo"
		rows={2}
		value={forwardTo.join('\n')}
		readonly={!canForward}
		placeholder="you@gmail.com"
		autocapitalize="off"
		spellcheck="false"
		class="font-mono text-sm"
		aria-invalid={errors.forwardTo ? 'true' : undefined}
	/>
	{#if errors.forwardTo}
		<Field.Error>{errors.forwardTo}</Field.Error>
	{:else}
		<Field.Description>
			{#if canForward}
				Optional. Up to {EMAIL_INBOUND_LIMITS.forwardsPerRoute} addresses, one per line. A new address
				gets a link and receives mail once its owner confirms.
			{:else}
				Forwarding needs the email:inbox permission, because it is a way to read the mail.
			{/if}
		</Field.Description>
	{/if}
</Field.Field>
<Field.Field data-invalid={errors.description ? true : undefined}>
	<Field.Label for="{prefix}-description">Note</Field.Label>
	<Input
		id="{prefix}-description"
		name="description"
		value={description}
		placeholder="Optional, e.g. Customer questions"
	/>
	{#if errors.description}<Field.Error>{errors.description}</Field.Error>{/if}
</Field.Field>
