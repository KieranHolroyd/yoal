<script lang="ts">
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import LoaderCircleIcon from '@lucide/svelte/icons/loader-circle';
	import RotateCcwIcon from '@lucide/svelte/icons/rotate-ccw';
	import * as AlertDialog from '#lib/components/ui/alert-dialog/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { runAction } from '#lib/actions.js';

	/**
	 * Confirm a one-click platform rollback (D450). The request goes through `runAction`, so a
	 * stale step-up opens the verify dialog and retries once (STEP-UP.md §6).
	 */
	let {
		open = $bindable(false),
		current,
		previous,
		nodeName,
		onrequested
	}: {
		open?: boolean;
		current: string;
		previous: string;
		/** The control-plane host whose agent runs the rollback. */
		nodeName: string;
		onrequested: () => void;
	} = $props();

	let database = $state<'keep' | 'restore'>('keep');
	let requesting = $state(false);

	async function submit() {
		requesting = true;
		try {
			const result = await runAction('?/rollback', { toVersion: previous, database });
			if (result.type === 'success') {
				open = false;
				onrequested();
			}
		} finally {
			requesting = false;
		}
	}
</script>

<AlertDialog.Root bind:open>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Media class="bg-warning/10 text-warning">
				<RotateCcwIcon />
			</AlertDialog.Media>
			<AlertDialog.Title>Roll back to v{previous}?</AlertDialog.Title>
			<AlertDialog.Description>
				The agent on {nodeName} switches the control plane back to the release it ran before. A fleet
				rollout in progress is paused first; deployed sites keep serving.
			</AlertDialog.Description>
		</AlertDialog.Header>

		<div class="space-y-4 text-sm">
			<p class="flex items-center gap-3 font-mono tabular-nums">
				<span class="text-muted-foreground">v{current}</span>
				<ArrowRightIcon class="size-3.5 text-muted-foreground" aria-label="to" />
				<span class="font-semibold">v{previous}</span>
			</p>

			<div class="space-y-1.5">
				<label for="rollback-database" class="text-xs font-medium text-muted-foreground"
					>Control database</label
				>
				<NativeSelect.Root id="rollback-database" bind:value={database} class="w-full">
					<NativeSelect.Option value="keep">Keep the current data (default)</NativeSelect.Option>
					<NativeSelect.Option value="restore"
						>Restore the snapshot taken before v{current}</NativeSelect.Option
					>
				</NativeSelect.Root>
				<p class="text-xs text-pretty text-muted-foreground">
					{#if database === 'keep'}
						v{previous} runs against the current database, including any newer migrations. Nothing
						written since the update is lost.
					{:else}
						The database goes back to how it was before v{current} was installed. Changes made since
						are lost; the updater snapshots the current database first so the rollback can itself be
						undone.
					{/if}
				</p>
			</div>

			<p class="text-xs text-pretty text-muted-foreground">
				The dashboard and API are down for a few seconds while it switches. You may be asked to verify
				it’s you.
			</p>
		</div>

		<AlertDialog.Footer>
			<AlertDialog.Cancel disabled={requesting}>Cancel</AlertDialog.Cancel>
			<Button variant="destructive" disabled={requesting} onclick={submit}>
				{#if requesting}<LoaderCircleIcon class="animate-spin" aria-hidden="true" />{/if}
				Roll back
			</Button>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
