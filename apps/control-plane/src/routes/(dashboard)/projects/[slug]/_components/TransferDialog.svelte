<script lang="ts">
	import ArrowRightLeftIcon from '@lucide/svelte/icons/arrow-right-left';
	import CircleAlertIcon from '@lucide/svelte/icons/circle-alert';
	import type { ProjectTransferPlan } from '@yoal/contracts';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { runAction } from '#lib/actions.js';
	import { askConfirm } from '#lib/confirm.svelte.js';

	/**
	 * Move a project to another organisation (docs/ORGANISATIONS.md O12): pick the target, see the
	 * plan (what moves with it, what is cleared, what blocks it), then confirm with the slug.
	 */
	let {
		open = $bindable(false),
		project,
		targets
	}: {
		open?: boolean;
		project: { slug: string; name: string };
		targets: Array<{ id: string; name: string; role: string }>;
	} = $props();

	let orgId = $state('');
	let plan = $state<ProjectTransferPlan | null>(null);
	let checking = $state(false);
	let error = $state('');

	$effect(() => {
		if (open) {
			plan = null;
			error = '';
		}
	});

	async function check() {
		if (!orgId) return;
		checking = true;
		error = '';
		plan = null;
		const result = await runAction('?/transferPlan', { orgId }, { apply: false, toast: false });
		checking = false;
		if (result.type === 'success')
			plan = (result.data as { transferPlan: ProjectTransferPlan }).transferPlan;
		else if (result.type === 'failure')
			error = String(
				(result.data as { message?: unknown } | undefined)?.message ?? 'Could not check the move.'
			);
		else error = 'Could not check the move.';
	}

	function move() {
		if (!plan || plan.blockers.length > 0) return;
		open = false;
		askConfirm({
			title: `Move ${project.name} to ${plan.to.name}?`,
			description: `Its sites keep their addresses. Everything listed moves with it and is re-encrypted for ${plan.to.name}; the links listed are cleared. You will be switched to ${plan.to.name}.`,
			confirmLabel: 'Move project',
			tone: 'danger',
			typeToConfirm: project.slug,
			action: '?/transfer',
			fields: { orgId }
		});
	}

	const movesList = $derived(
		plan
			? [
					...plan.moves.databases.map((name) => `Database ${name}`),
					...plan.moves.storage.map((name) => `Storage ${name}`),
					...plan.moves.brokers.map((name) => `Queue ${name}`),
					...plan.moves.volumes.map((name) => `Volume ${name}`),
					...plan.moves.images.map((image) => `Images ${image.from} → ${image.to}`)
				]
			: []
	);
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2"
				><ArrowRightLeftIcon class="size-4 text-muted-foreground" /> Move to another organisation</Dialog.Title
			>
			<Dialog.Description>
				The project, its deployments, domains, variables and secrets move, along with any database,
				storage or queue that only this project uses.
			</Dialog.Description>
		</Dialog.Header>

		<div class="flex flex-wrap items-center gap-2">
			<NativeSelect.Root
				bind:value={orgId}
				aria-label="Target organisation"
				class="min-w-56 flex-1"
			>
				<NativeSelect.Option value="">Choose an organisation…</NativeSelect.Option>
				{#each targets as target (target.id)}
					<NativeSelect.Option value={target.id}>{target.name} · {target.role}</NativeSelect.Option>
				{/each}
			</NativeSelect.Root>
			<Button variant="outline" disabled={!orgId || checking} onclick={check}>
				{#if checking}<Spinner />{/if}Check
			</Button>
		</div>

		{#if error}
			<Alert.Root variant="destructive"
				><CircleAlertIcon /><Alert.Description>{error}</Alert.Description></Alert.Root
			>
		{/if}

		{#if plan}
			<div class="space-y-3 text-sm">
				{#if plan.blockers.length > 0}
					<div class="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
						<p class="font-medium text-destructive">It cannot move yet</p>
						<ul class="mt-1 list-disc space-y-1 pl-4">
							{#each plan.blockers as blocker (blocker)}<li>{blocker}</li>{/each}
						</ul>
					</div>
				{/if}
				<div>
					<p class="font-medium">Moves with it</p>
					{#if movesList.length}
						<ul class="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
							{#each movesList as item (item)}<li>{item}</li>{/each}
						</ul>
					{:else}
						<p class="text-muted-foreground">
							Only the project itself; nothing else is attached to it alone.
						</p>
					{/if}
				</div>
				{#if plan.cleared.length}
					<div>
						<p class="font-medium">Cleared</p>
						<ul class="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
							{#each plan.cleared as item (item)}<li>{item}</li>{/each}
						</ul>
					</div>
				{/if}
			</div>
		{/if}

		<Dialog.Footer>
			<Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
			<Button variant="destructive" disabled={!plan || plan.blockers.length > 0} onclick={move}
				>Move…</Button
			>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
