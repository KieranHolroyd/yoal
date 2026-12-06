<script lang="ts">
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import AiGate from '../_lib/AiGate.svelte';
	import GatewayUrl from '../_lib/GatewayUrl.svelte';
	import RoutePicker from '../_lib/RoutePicker.svelte';
	import Snippets from '../_lib/Snippets.svelte';
	import { TASK_ORDER, routeGroups, taskLabel } from '../_lib/ai.js';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();
	const area = $derived(data.aiArea);

	const PROMPTS: Record<string, string> = {
		chat: 'Write a haiku about servers.',
		embed: 'The quick brown fox jumps over the lazy dog.',
		rerank: 'Which plan includes backups?',
		moderate: 'https://example.com/photo.jpg',
		detect: 'https://example.com/street.jpg',
		read: 'https://example.com/invoice.pdf',
		transcribe: 'meeting.mp3',
		speak: 'Your build finished successfully.'
	};

	const all = $derived(routeGroups(data.choices).flatMap((group) => group.items));
	let model = $state(page.url.searchParams.get('model') ?? '');
	let task = $state(page.url.searchParams.get('task') ?? 'chat');
	let prompt = $state('');

	$effect.pre(() => {
		if (!model && all[0]) model = all[0].route;
	});

	/** Tasks the chosen route serves; aliases and provider models could serve anything. */
	const tasks = $derived.by(() => {
		const known = all.find((item) => item.route === model)?.tasks ?? [];
		return known.length > 0 ? TASK_ORDER.filter((item) => known.includes(item)) : TASK_ORDER;
	});

	$effect.pre(() => {
		if (!tasks.includes(task)) task = tasks[0] ?? 'chat';
	});

	const input = $derived({
		baseUrl: area.gatewayBaseUrl,
		model: model || 'yoal/nsfw',
		task,
		prompt: prompt.trim() || PROMPTS[task] || ''
	});
	const promptLabel = $derived(
		task === 'moderate' || task === 'detect' || task === 'read'
			? 'File URL'
			: task === 'transcribe'
				? 'Audio file'
				: task === 'rerank'
					? 'Query'
					: task === 'speak'
						? 'Text to speak'
						: 'Prompt'
	);
</script>

<svelte:head>
	<title>AI playground · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.ai.playground"
		title="Playground"
		description="Pick a model and a task to get a ready-to-run request in curl, JavaScript or Python. Set YOAL_AI_KEY to one of your keys first."
	>
		{#if area.can.keys}
			<Button variant="outline" href={`${resolve('/(dashboard)/ai/keys')}?new=1`}>
				<KeyRoundIcon />
				New key
			</Button>
		{/if}
	</PageHeader>

	<AiGate {area}>
		{#if all.length === 0}
			<EmptyState
				icon={FlaskConicalIcon}
				title="Nothing to call yet"
				description="Start a server, turn on a shared model or connect a provider, then come back here."
			>
				<Button href={resolve('/(dashboard)/ai/servers')}>Open servers</Button>
			</EmptyState>
		{:else}
			<div class="grid gap-6 lg:grid-cols-[22rem_1fr]">
				<Panel title="Request">
					<Field.Group>
						<Field.Field>
							<Field.Label for="pg-model">Model</Field.Label>
							<RoutePicker id="pg-model" bind:value={model} choices={data.choices} />
						</Field.Field>
						<Field.Field>
							<Field.Label for="pg-task">Task</Field.Label>
							<NativeSelect.Root id="pg-task" bind:value={task} class="w-full">
								{#each tasks as item (item)}
									<NativeSelect.Option value={item}>{taskLabel(item)}</NativeSelect.Option>
								{/each}
							</NativeSelect.Root>
						</Field.Field>
						<Field.Field>
							<Field.Label for="pg-prompt">{promptLabel}</Field.Label>
							<Textarea id="pg-prompt" bind:value={prompt} rows={4} placeholder={PROMPTS[task]} />
						</Field.Field>
					</Field.Group>
				</Panel>
				<div class="min-w-0 space-y-4">
					<GatewayUrl url={area.gatewayBaseUrl} />
					<Snippets {input} />
				</div>
			</div>
		{/if}
	</AiGate>
</div>
