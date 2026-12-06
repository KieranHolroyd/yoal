<script lang="ts">
	import type { Snippet } from 'svelte';
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import type { AiArea } from './ai.js';

	/** Shows the AI-off and no-permission states once, so every page renders only its content. */
	let { area, children }: { area: AiArea; children: Snippet } = $props();
</script>

{#if !area.enabled}
	<Notice tone="warning" title="AI is switched off">
		Set <code class="font-mono">YOAL_FEATURE_AI=1</code> on the control plane to run model servers and
		the gateway. Existing settings are kept.
	</Notice>
{:else if !area.can.read}
	<EmptyState
		icon={ShieldAlertIcon}
		title="AI is not visible"
		description="This account does not have the ai:read permission in this organisation."
	/>
{:else}
	{@render children()}
{/if}
