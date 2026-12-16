<script lang="ts">
	import ArrowRightIcon from '@lucide/svelte/icons/arrow-right';
	import ExternalLinkIcon from '@lucide/svelte/icons/external-link';
	import HistoryIcon from '@lucide/svelte/icons/history';
	import RocketIcon from '@lucide/svelte/icons/rocket';
	import {
		envScopeLabel,
		type DeploymentChangePreview,
		type DeploymentChangeSide
	} from '@yoal/contracts';
	import * as Alert from '#lib/components/ui/alert/index.js';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { runAction } from '#lib/actions.js';
	import { formatDateTime } from '../../../_lib/format.js';

	/**
	 * Confirm a promote or rollback with what it changes (D380): the deployment it moves to (short
	 * id, commit message, date), the commit range, and the runtime spec and variable names that
	 * differ. Values are never shown, only names.
	 *
	 * `mode: 'rollback'` runs `?/rollback` (production's own history); `mode: 'promote'` runs
	 * `?/promote` for production or `?/promoteEnvironment` for a named environment.
	 */
	let {
		open = $bindable(false),
		mode,
		deploymentId,
		environment = null,
		preview = null,
		productionUrl
	}: {
		open?: boolean;
		mode: 'rollback' | 'promote';
		deploymentId: string | null;
		/** A named environment's slug; null is production. */
		environment?: string | null;
		/** A preview the page already loaded (the rollback target); fetched otherwise. */
		preview?: DeploymentChangePreview | null;
		productionUrl: string;
	} = $props();

	let loaded = $state<DeploymentChangePreview | null>(null);
	let loading = $state(false);
	let running = $state(false);
	let error = $state('');

	const shown = $derived(loaded ?? preview);

	$effect(() => {
		if (!open || !deploymentId) return;
		error = '';
		if (preview && preview.to.id === deploymentId) {
			loaded = null;
			return;
		}
		void load(deploymentId);
	});

	async function load(id: string) {
		loading = true;
		loaded = null;
		const result = await runAction(
			'?/changePreview',
			{ deploymentId: id, ...(environment ? { environment } : {}) },
			{ apply: false, toast: false }
		);
		loading = false;
		if (result.type === 'success')
			loaded = (result.data as { changePreview: DeploymentChangePreview }).changePreview;
		else if (result.type === 'failure')
			error = String(
				(result.data as { message?: unknown } | undefined)?.message ?? 'Could not load the changes.'
			);
		else error = 'Could not load the changes.';
	}

	const isRollback = $derived(mode === 'rollback' || Boolean(shown?.backwards));
	const title = $derived(
		!shown
			? mode === 'rollback'
				? 'Roll back production?'
				: 'Promote this deployment?'
			: `${isRollback ? 'Roll back' : 'Promote'} ${shown.environment.name} to ${shown.to.shortId}?`
	);

	async function confirm() {
		if (!shown || !deploymentId) return;
		running = true;
		let result;
		if (mode === 'rollback')
			result = await runAction('?/rollback', { expectedDeploymentId: deploymentId });
		else if (environment)
			result = await runAction('?/promoteEnvironment', {
				environmentSlug: environment,
				deploymentId
			});
		else result = await runAction('?/promote', { deploymentId });
		running = false;
		if (result.type === 'success') open = false;
	}

	function describe(side: DeploymentChangeSide): string {
		return side.commitMessage?.split('\n')[0] ?? side.message ?? 'No commit message';
	}

	const totalChanges = $derived(
		shown
			? shown.spec.length +
					shown.env.added.length +
					shown.env.removed.length +
					shown.env.changed.length +
					shown.secrets.added.length +
					shown.secrets.removed.length
			: 0
	);
</script>

{#snippet side(label: string, item: DeploymentChangeSide)}
	<div class="min-w-0 flex-1 rounded-md border p-3">
		<p class="text-xs text-muted-foreground">{label}</p>
		<p class="mt-1 flex flex-wrap items-center gap-1.5">
			<span class="font-mono text-sm">{item.shortId}</span>
			{#if item.commitSha}<Badge variant="outline" class="font-mono"
					>{item.commitSha.slice(0, 7)}</Badge
				>{/if}
			{#if item.envScope && item.envScope !== 'production'}
				<Badge variant="secondary">{envScopeLabel(item.envScope)} variables</Badge>
			{/if}
		</p>
		<p class="mt-1 line-clamp-2 text-sm break-words" title={describe(item)}>{describe(item)}</p>
		<p class="mt-1 text-xs text-muted-foreground">
			<time datetime={item.createdAt}>{formatDateTime(item.createdAt)}</time>
		</p>
	</div>
{/snippet}

<Dialog.Root bind:open>
	<Dialog.Content class="sm:max-w-xl">
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2">
				{#if isRollback}<HistoryIcon class="size-4 text-muted-foreground" />{:else}<RocketIcon
						class="size-4 text-muted-foreground"
					/>{/if}
				{title}
			</Dialog.Title>
			<Dialog.Description>
				{#if shown}
					{shown.environment.isProduction ? productionUrl : shown.environment.name} will serve
					{shown.to.shortId}. Code and config move together; nothing is deleted, and you can move
					back at any time.
				{:else}
					Checking what changes…
				{/if}
			</Dialog.Description>
		</Dialog.Header>

		{#if loading}
			<div class="flex items-center gap-2 py-6 text-sm text-muted-foreground">
				<Spinner /> Comparing deployments…
			</div>
		{:else if error}
			<Alert.Root variant="destructive">
				<Alert.Description>{error}</Alert.Description>
			</Alert.Root>
		{:else if shown}
			<div class="space-y-4">
				<div class="flex flex-col items-stretch gap-2 sm:flex-row sm:items-center">
					{#if shown.from}
						{@render side('Serving now', shown.from)}
						<ArrowRightIcon
							class="mx-auto size-4 shrink-0 rotate-90 text-muted-foreground sm:rotate-0"
						/>
					{/if}
					{@render side(isRollback ? 'Rolls back to' : 'Moves to', shown.to)}
				</div>

				{#if shown.from?.commitSha && shown.to.commitSha && shown.from.commitSha !== shown.to.commitSha}
					<p class="flex flex-wrap items-center gap-2 text-sm">
						<span class="text-muted-foreground">Commits</span>
						<code class="font-mono text-xs"
							>{shown.from.commitSha.slice(0, 7)}…{shown.to.commitSha.slice(0, 7)}</code
						>
						{#if shown.compareUrl}
							<!-- eslint-disable svelte/no-navigation-without-resolve -- external forge compare link -->
							<a
								href={shown.compareUrl}
								target="_blank"
								rel="noreferrer noopener"
								class="inline-flex items-center gap-1 text-xs underline underline-offset-2"
							>
								Compare on the forge <ExternalLinkIcon class="size-3" />
							</a>
							<!-- eslint-enable svelte/no-navigation-without-resolve -->
						{/if}
					</p>
				{/if}

				<div class="space-y-2 rounded-md border p-3 text-sm">
					<p class="font-medium">What changes</p>
					{#if !shown.releaseChanged && totalChanges === 0}
						<p class="text-muted-foreground">
							Same release and configuration as what serves now; this only moves the pointer.
						</p>
					{:else}
						<ul class="space-y-1.5">
							{#if shown.releaseChanged}
								<li>Code: a different release</li>
							{/if}
							{#each shown.spec as change (change.field)}
								<li class="break-words">
									<span class="font-mono text-xs">{change.field}</span>:
									<span class="text-muted-foreground">{change.from ?? 'unset'}</span>
									→ <span>{change.to ?? 'unset'}</span>
								</li>
							{/each}
							{#if shown.env.added.length > 0}
								<li>
									Variables added: <span class="font-mono text-xs"
										>{shown.env.added.join(', ')}</span
									>
								</li>
							{/if}
							{#if shown.env.changed.length > 0}
								<li>
									Variables changed: <span class="font-mono text-xs"
										>{shown.env.changed.join(', ')}</span
									>
								</li>
							{/if}
							{#if shown.env.removed.length > 0}
								<li>
									Variables removed: <span class="font-mono text-xs"
										>{shown.env.removed.join(', ')}</span
									>
								</li>
							{/if}
							{#if shown.secrets.added.length > 0}
								<li>
									Secrets added or re-pointed: <span class="font-mono text-xs"
										>{shown.secrets.added.join(', ')}</span
									>
								</li>
							{/if}
							{#if shown.secrets.removed.length > 0}
								<li>
									Secrets removed: <span class="font-mono text-xs"
										>{shown.secrets.removed.join(', ')}</span
									>
								</li>
							{/if}
						</ul>
					{/if}
					{#if shown.to.envScope && shown.to.envScope !== (shown.environment.isProduction ? 'production' : `env:${shown.environment.slug}`)}
						<p class="text-xs text-muted-foreground">
							This deployment was created with the {envScopeLabel(shown.to.envScope)} variables, and they
							move with it.
						</p>
					{/if}
				</div>
			</div>
		{/if}

		<Dialog.Footer>
			<Button variant="outline" onclick={() => (open = false)}>Cancel</Button>
			<Button onclick={confirm} disabled={!shown || loading || running}>
				{#if running}<Spinner />{/if}
				{isRollback ? 'Roll back' : 'Promote'}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
