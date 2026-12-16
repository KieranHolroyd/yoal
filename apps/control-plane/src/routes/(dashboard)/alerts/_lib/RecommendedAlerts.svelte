<script lang="ts">
	/**
	 * Recommended alerts (docs/ALERTS.md §8, D421): projects that have a production deployment and
	 * no rules yet are offered 5xx rate, p95 latency and traffic stopped. Nothing is created until
	 * someone presses "Enable recommended alerts"; "Not now" hides the offer for that project.
	 * Renders nothing when there is no offer, so it can sit on the alerts page and a project page.
	 */
	import type { AlertRecommendation } from '@yoal/contracts';
	import { createQuery, useQueryClient } from '@tanstack/svelte-query';
	import { toast } from '#lib/inbox/toast.js';
	import SparklesIcon from '@lucide/svelte/icons/sparkles';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { errorText } from '#lib/query.js';
	import { answerRecommendation, keys, listRecommendations } from './api.js';

	let { project }: { project?: string } = $props();

	const queryClient = useQueryClient();
	const query = createQuery(() => ({
		queryKey: keys.recommendations(project),
		queryFn: ({ signal }) => listRecommendations(project, signal),
		staleTime: 60_000
	}));
	const offers = $derived(query.data ?? []);

	let busy = $state<string | null>(null);

	async function answer(offer: AlertRecommendation, action: 'enable' | 'dismiss') {
		busy = `${offer.projectId}:${action}`;
		try {
			const rules = await answerRecommendation(offer.projectId, action);
			if (action === 'enable')
				toast.success(`${rules.length} alert rules enabled for ${offer.projectName}`);
			void queryClient.invalidateQueries({ queryKey: keys.all });
		} catch (error) {
			toast.error(errorText(error, 'Could not save your answer.'));
		} finally {
			busy = null;
		}
	}
</script>

{#each offers as offer (offer.projectId)}
	<Card.Root class="border-brand/30 bg-brand/5">
		<Card.Header>
			<Card.Title class="flex items-center gap-2 text-sm">
				<SparklesIcon class="size-4 text-brand" />Recommended alerts for {offer.projectName}
			</Card.Title>
			<Card.Description>
				{offer.projectName} is live but nothing watches it yet. These rules notify your channels when
				it breaks. You can edit or delete them afterwards.
			</Card.Description>
		</Card.Header>
		<Card.Content class="space-y-3">
			<ul class="grid gap-2 sm:grid-cols-3">
				{#each offer.rules as rule (rule.template)}
					<li class="rounded-md border bg-background px-3 py-2">
						<span class="block text-sm font-medium">{rule.name}</span>
						<span class="block text-xs text-muted-foreground">{rule.description}</span>
					</li>
				{/each}
			</ul>
			<div class="flex flex-wrap gap-2">
				<Button size="sm" disabled={busy !== null} onclick={() => answer(offer, 'enable')}>
					{#if busy === `${offer.projectId}:enable`}<Spinner />{/if}Enable recommended alerts
				</Button>
				<Button
					size="sm"
					variant="ghost"
					disabled={busy !== null}
					onclick={() => answer(offer, 'dismiss')}>Not now</Button
				>
			</div>
		</Card.Content>
	</Card.Root>
{/each}
