<script lang="ts">
	import ShieldAlertIcon from '@lucide/svelte/icons/shield-alert';
	import ShieldCheckIcon from '@lucide/svelte/icons/shield-check';
	import type { DatabaseBackupSummary } from '@yoal/contracts';
	import { verifiedLabel } from './verified.js';

	/** "Verified N days ago" for a database's backups (D414). Renders nothing when backups are off. */
	let { backup }: { backup: Pick<DatabaseBackupSummary, 'enabled' | 'lastVerifiedAt' | 'verify'> } =
		$props();

	const label = $derived(verifiedLabel(backup));
	const toneClass = {
		success: 'text-success',
		warning: 'text-warning',
		danger: 'text-destructive',
		muted: 'text-muted-foreground'
	} as const;
</script>

{#if label}
	<span class="inline-flex items-center gap-1 text-xs {toneClass[label.tone]}" title={label.title}>
		{#if label.tone === 'success' || label.tone === 'muted'}
			<ShieldCheckIcon class="size-3.5" />
		{:else}
			<ShieldAlertIcon class="size-3.5" />
		{/if}
		{label.text}
	</span>
{/if}
