<script lang="ts">
	import CpuIcon from '@lucide/svelte/icons/cpu';
	import CloudIcon from '@lucide/svelte/icons/cloud';
	import ZapIcon from '@lucide/svelte/icons/zap';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import * as Tooltip from '#lib/components/ui/tooltip/index.js';
	import { hardwareTone, type RouteHardware } from './ai.js';

	/**
	 * Where a model runs and roughly how fast (D463): `CPU`, `CPU — slow`, `GPU` or `Provider`,
	 * with rough tokens/s for chat on CPU and the reasoning in a tooltip.
	 */
	let {
		hardware,
		showSpeed = true,
		class: className = ''
	}: { hardware: RouteHardware | null | undefined; showSpeed?: boolean; class?: string } =
		$props();

	const Icon = $derived(
		hardware?.device === 'provider' ? CloudIcon : hardware?.device === 'gpu' ? ZapIcon : CpuIcon
	);
</script>

{#if hardware}
	<Tooltip.Root>
		<Tooltip.Trigger>
			{#snippet child({ props })}
				<span {...props} class="inline-flex items-center gap-1.5 {className}">
					<Badge variant={hardwareTone(hardware)} class="shrink-0">
						<Icon />
						{hardware.label}
					</Badge>
					{#if showSpeed && hardware.approxTokensPerSecond}
						<span class="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
							>~{hardware.approxTokensPerSecond} tok/s</span
						>
					{/if}
				</span>
			{/snippet}
		</Tooltip.Trigger>
		<Tooltip.Content class="max-w-xs">{hardware.note}</Tooltip.Content>
	</Tooltip.Root>
{/if}
