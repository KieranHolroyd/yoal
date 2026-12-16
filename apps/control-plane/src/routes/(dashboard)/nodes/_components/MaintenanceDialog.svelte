<script lang="ts">
	import WrenchIcon from '@lucide/svelte/icons/wrench';
	import FormDialog from '#lib/components/yoal/FormDialog.svelte';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';

	/**
	 * Put a node in maintenance (D452): say why and, optionally, until when. Distinct from a drain:
	 * nothing moves, the node only stops taking new placements, goes quiet in alerts and is skipped
	 * by fleet rollouts.
	 */
	let {
		open = $bindable(false),
		node
	}: {
		open?: boolean;
		node: { id: string; name: string; maintenance: { reason: string; until: string | null } | null };
	} = $props();

	/** `datetime-local` wants local wall time without a zone. */
	function localValue(iso: string | null): string {
		if (!iso) return '';
		const date = new Date(iso);
		const shifted = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
		return shifted.toISOString().slice(0, 16);
	}
	// The browser's offset, not the server's: read after hydration.
	let tzOffset = $state('0');
	$effect(() => {
		tzOffset = String(new Date().getTimezoneOffset());
	});
</script>

<FormDialog
	bind:open
	icon={WrenchIcon}
	title={node.maintenance ? `Change maintenance on ${node.name}` : `Put ${node.name} in maintenance`}
	description="No new apps, databases or copies are placed here, its alerts are quiet and fleet updates skip it. Everything already on it keeps running here: to move work off, drain it instead."
	action="?/setMaintenance"
	submitLabel={node.maintenance ? 'Save' : 'Start maintenance'}
>
	<input type="hidden" name="nodeId" value={node.id} />
	<input type="hidden" name="maintenance" value="true" />
	<input type="hidden" name="tzOffset" value={tzOffset} />
	<Field.Group>
		<Field.Field>
			<Field.Label for="maintenance-reason">Reason</Field.Label>
			<Input
				id="maintenance-reason"
				name="reason"
				required
				maxlength={200}
				placeholder="Kernel upgrade and reboot"
				value={node.maintenance?.reason ?? ''}
			/>
			<Field.Description>Shown on the node's badge and kept in the audit log.</Field.Description>
		</Field.Field>
		<Field.Field>
			<Field.Label for="maintenance-until">Ends</Field.Label>
			<Input
				id="maintenance-until"
				name="until"
				type="datetime-local"
				value={localValue(node.maintenance?.until ?? null)}
			/>
			<Field.Description>
				Optional. Maintenance ends by itself at this time; left blank, it lasts until you end it.
			</Field.Description>
		</Field.Field>
	</Field.Group>
</FormDialog>
