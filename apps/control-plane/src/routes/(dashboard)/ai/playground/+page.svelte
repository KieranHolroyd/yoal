<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import BookmarkIcon from '@lucide/svelte/icons/bookmark';
	import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import PlayIcon from '@lucide/svelte/icons/play';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SquareIcon from '@lucide/svelte/icons/square';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import XIcon from '@lucide/svelte/icons/x';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { toast } from '#lib/inbox/toast.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import AiGate from '../_lib/AiGate.svelte';
	import GatewayUrl from '../_lib/GatewayUrl.svelte';
	import RoutePicker from '../_lib/RoutePicker.svelte';
	import Snippets from '../_lib/Snippets.svelte';
	import { TASK_ORDER, routeGroups, taskLabel } from '../_lib/ai.js';
	import {
		cost,
		costKind,
		formatCount,
		formatMs,
		formatRate,
		runMetrics,
		type RunTiming
	} from './_lib/metrics.js';
	import {
		readSavedPrompts,
		savedPromptsKey,
		withSavedPrompt,
		withoutSavedPrompt,
		writeSavedPrompts,
		type SavedPrompt
	} from './_lib/saved-prompts.js';
	import type { StreamUsage } from './_lib/sse.js';
	import { streamChat, type PlaygroundChatRequest } from './_lib/stream.js';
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
	/** Columns in the compare view (D464). */
	const MAX_COLUMNS = 3;

	const all = $derived(routeGroups(data.choices).flatMap((group) => group.items));
	const chatRoutes = $derived(
		routeGroups(data.choices, 'chat').flatMap((group) => group.items.map((item) => item.route))
	);
	let model = $state(page.url.searchParams.get('model') ?? '');
	let task = $state(page.url.searchParams.get('task') ?? 'chat');
	let prompt = $state('');
	let system = $state('');
	let temperature = $state('');
	let maxTokens = $state('');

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

	// ---------------------------------------------------------------- streaming runs (D464)

	interface Run {
		output: string;
		reasoning: string;
		error: string | null;
		running: boolean;
		stopped: boolean;
		finish: string | null;
		timing: RunTiming | null;
		usage: StreamUsage | null;
	}
	interface Column {
		id: number;
		/** Unused for the first column, which is the page's `model`. */
		model: string;
		run: Run;
	}

	const emptyRun = (): Run => ({
		output: '',
		reasoning: '',
		error: null,
		running: false,
		stopped: false,
		finish: null,
		timing: null,
		usage: null
	});

	let nextId = 1;
	let columns = $state<Column[]>([{ id: 0, model: '', run: emptyRun() }]);
	/** Not reactive: one controller per running column, by column id. */
	const controllers = new Map<number, AbortController>();
	const streamUrl = resolve('/(dashboard)/ai/playground/stream');

	const modelOf = (column: Column, index: number) => (index === 0 ? model : column.model);
	const anyRunning = $derived(columns.some((column) => column.run.running));

	/** Ticks while something runs, so elapsed time moves. */
	let now = $state(performance.now());
	$effect(() => {
		if (!anyRunning) return;
		const timer = setInterval(() => (now = performance.now()), 100);
		return () => clearInterval(timer);
	});

	function addColumn() {
		if (columns.length >= MAX_COLUMNS) return;
		const used = new Set(columns.map(modelOf));
		const next = chatRoutes.find((route) => !used.has(route)) ?? chatRoutes[0] ?? '';
		columns.push({ id: nextId++, model: next, run: emptyRun() });
	}

	function removeColumn(id: number) {
		stop(id);
		columns = columns.filter((column) => column.id !== id);
	}

	function stop(id?: number) {
		for (const [key, controller] of controllers) {
			if (id === undefined || key === id) controller.abort();
		}
	}

	function numberIn(raw: string, min: number, max: number, integer = false): number | undefined {
		if (raw.trim() === '') return undefined;
		const value = Number(raw);
		if (!Number.isFinite(value) || value < min || value > max) return undefined;
		return integer ? Math.round(value) : value;
	}

	function requestFor(route: string): PlaygroundChatRequest {
		const messages: PlaygroundChatRequest['messages'] = [];
		if (system.trim()) messages.push({ role: 'system', content: system });
		messages.push({ role: 'user', content: prompt.trim() || PROMPTS.chat });
		const t = numberIn(temperature, 0, 2);
		const m = numberIn(maxTokens, 1, 32_768, true);
		return {
			model: route,
			messages,
			...(t !== undefined ? { temperature: t } : {}),
			...(m !== undefined ? { max_tokens: m } : {})
		};
	}

	async function runColumn(column: Column, route: string) {
		controllers.get(column.id)?.abort();
		const controller = new AbortController();
		controllers.set(column.id, controller);
		column.run = {
			...emptyRun(),
			running: true,
			timing: { startedAt: performance.now(), firstTokenAt: null, endedAt: null }
		};
		const run = column.run;
		const firstToken = () => {
			if (run.timing && run.timing.firstTokenAt === null) run.timing.firstTokenAt = performance.now();
		};
		try {
			const outcome = await streamChat({
				body: requestFor(route),
				signal: controller.signal,
				url: streamUrl,
				onEvent: (event) => {
					switch (event.type) {
						case 'delta':
							firstToken();
							run.output += event.text;
							break;
						case 'reasoning':
							firstToken();
							run.reasoning += event.text;
							break;
						case 'usage':
							run.usage = event.usage;
							break;
						case 'finish':
							run.finish = event.reason;
							break;
						case 'error':
							run.error = event.message;
							break;
					}
				}
			});
			if (outcome.aborted) run.stopped = true;
		} catch (error) {
			run.error = error instanceof Error ? error.message : String(error);
		} finally {
			run.running = false;
			if (run.timing) run.timing.endedAt = performance.now();
			if (controllers.get(column.id) === controller) controllers.delete(column.id);
		}
	}

	function runAll() {
		columns.forEach((column, index) => {
			const route = modelOf(column, index);
			if (route) void runColumn(column, route);
		});
	}

	function onPromptKey(event: KeyboardEvent) {
		if (task === 'chat' && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			if (!anyRunning) runAll();
		}
	}

	onDestroy(() => stop());

	// ---------------------------------------------------------------- saved prompts (D464)

	const storageKey = $derived(savedPromptsKey(data.user.id, data.org.id));
	let saved = $state<SavedPrompt[]>([]);
	let savedId = $state('');
	let saveName = $state('');

	onMount(() => {
		saved = readSavedPrompts(storageKey);
	});

	function savePrompt() {
		const name = saveName.trim();
		if (!name) return;
		const next = withSavedPrompt(
			saved,
			{
				name,
				system,
				user: prompt,
				temperature: numberIn(temperature, 0, 2) ?? null,
				maxTokens: numberIn(maxTokens, 1, 32_768, true) ?? null,
				models: columns.map(modelOf)
			},
			Date.now()
		);
		if (!writeSavedPrompts(storageKey, next)) {
			toast.error('This browser would not store the prompt (storage is blocked or full).');
			return;
		}
		saved = next;
		savedId = next[0]?.id ?? '';
		toast.success(`Saved “${name}” in this browser.`);
	}

	function loadPrompt(id: string) {
		savedId = id;
		const item = saved.find((entry) => entry.id === id);
		if (!item) return;
		system = item.system;
		prompt = item.user;
		temperature = item.temperature === null ? '' : String(item.temperature);
		maxTokens = item.maxTokens === null ? '' : String(item.maxTokens);
		saveName = item.name;
		const offered = new Set([...chatRoutes, ...all.map((choice) => choice.route)]);
		const models = item.models.filter((route) => offered.has(route));
		if (models.length > 0) {
			stop();
			model = models[0]!;
			columns = models.map((route, index) => ({
				id: index === 0 ? 0 : nextId++,
				model: index === 0 ? '' : route,
				run: emptyRun()
			}));
		}
	}

	function deletePrompt() {
		const item = saved.find((entry) => entry.id === savedId);
		if (!item) return;
		const next = withoutSavedPrompt(saved, item.id);
		if (!writeSavedPrompts(storageKey, next)) {
			toast.error('This browser would not update its saved prompts.');
			return;
		}
		saved = next;
		savedId = '';
	}
</script>

<svelte:head>
	<title>AI playground · Yoal</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		target="page.ai.playground"
		title="Playground"
		description="Chat with up to three models side by side, streamed as they answer, or pick another task to get a ready-to-run request in curl, JavaScript or Python."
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
						{#if task !== 'chat'}
							<Field.Field>
								<Field.Label for="pg-model">Model</Field.Label>
								<RoutePicker id="pg-model" bind:value={model} choices={data.choices} />
							</Field.Field>
						{/if}
						<Field.Field>
							<Field.Label for="pg-task">Task</Field.Label>
							<NativeSelect.Root id="pg-task" bind:value={task} class="w-full">
								{#each tasks as item (item)}
									<NativeSelect.Option value={item}>{taskLabel(item)}</NativeSelect.Option>
								{/each}
							</NativeSelect.Root>
						</Field.Field>
						{#if task === 'chat'}
							<Field.Field>
								<Field.Label for="pg-system">System prompt</Field.Label>
								<Textarea
									id="pg-system"
									bind:value={system}
									rows={2}
									placeholder="You are a helpful assistant."
								/>
							</Field.Field>
						{/if}
						<Field.Field>
							<Field.Label for="pg-prompt">{promptLabel}</Field.Label>
							<Textarea
								id="pg-prompt"
								bind:value={prompt}
								rows={4}
								placeholder={PROMPTS[task]}
								onkeydown={onPromptKey}
							/>
							{#if task === 'chat'}
								<Field.Description>⌘/Ctrl + Enter runs every column.</Field.Description>
							{/if}
						</Field.Field>
						{#if task === 'chat'}
							<div class="grid grid-cols-2 gap-3">
								<Field.Field>
									<Field.Label for="pg-temperature">Temperature</Field.Label>
									<Input
										id="pg-temperature"
										type="number"
										min="0"
										max="2"
										step="0.1"
										bind:value={temperature}
										placeholder="Model default"
									/>
								</Field.Field>
								<Field.Field>
									<Field.Label for="pg-max-tokens">Max tokens</Field.Label>
									<Input
										id="pg-max-tokens"
										type="number"
										min="1"
										max="32768"
										step="1"
										bind:value={maxTokens}
										placeholder="Model default"
									/>
								</Field.Field>
							</div>
							<div class="flex gap-2">
								{#if anyRunning}
									<Button variant="outline" class="flex-1" onclick={() => stop()}>
										<SquareIcon />
										Stop
									</Button>
								{:else}
									<Button class="flex-1" onclick={runAll}>
										<PlayIcon />
										{columns.length > 1 ? `Run ${columns.length} models` : 'Run'}
									</Button>
								{/if}
							</div>

							<Field.Set class="border-t pt-4">
								<Field.Legend variant="label" class="flex items-center gap-1.5">
									<BookmarkIcon class="size-3.5" />
									Saved prompts
								</Field.Legend>
								{#if saved.length > 0}
									<div class="flex gap-2">
										<NativeSelect.Root
											aria-label="Saved prompts"
											value={savedId}
											onchange={(event) =>
												loadPrompt((event.currentTarget as HTMLSelectElement).value)}
											class="w-full"
										>
											<NativeSelect.Option value="" disabled>Load a prompt…</NativeSelect.Option>
											{#each saved as item (item.id)}
												<NativeSelect.Option value={item.id}>{item.name}</NativeSelect.Option>
											{/each}
										</NativeSelect.Root>
										<Button
											variant="ghost"
											size="icon"
											disabled={!savedId}
											onclick={deletePrompt}
											aria-label="Delete the saved prompt"
										>
											<Trash2Icon />
										</Button>
									</div>
								{/if}
								<div class="flex gap-2">
									<Input
										bind:value={saveName}
										placeholder="Name"
										aria-label="Name for the saved prompt"
										maxlength={80}
									/>
									<Button variant="outline" disabled={!saveName.trim()} onclick={savePrompt}>
										Save
									</Button>
								</div>
								<Field.Description>
									Kept in this browser only: the prompts, parameters and compared models.
								</Field.Description>
							</Field.Set>
						{/if}
					</Field.Group>
				</Panel>

				<div class="min-w-0 space-y-4">
					{#if task === 'chat'}
						<Panel title="Responses">
							{#snippet actions()}
								{#if columns.length < MAX_COLUMNS}
									<Button variant="outline" size="sm" onclick={addColumn}>
										<PlusIcon />
										Compare a model
									</Button>
								{/if}
							{/snippet}
							<div
								class="grid gap-4 {columns.length === 3
									? 'xl:grid-cols-3'
									: columns.length === 2
										? 'md:grid-cols-2'
										: ''}"
							>
								{#each columns as column, index (column.id)}
									{@const route = modelOf(column, index)}
									{@const run = column.run}
									{@const metrics = run.timing ? runMetrics(run.timing, run.usage, now) : null}
									{@const price = cost(costKind(data.choices, route))}
									<section class="flex min-w-0 flex-col gap-3" aria-label={`Column ${index + 1}`}>
										<div class="flex items-start gap-2">
											<div class="min-w-0 flex-1">
												{#if index === 0}
													<RoutePicker
														id="pg-column-0"
														bind:value={model}
														choices={data.choices}
														task="chat"
													/>
												{:else}
													<RoutePicker
														id={`pg-column-${column.id}`}
														bind:value={column.model}
														choices={data.choices}
														task="chat"
													/>
												{/if}
											</div>
											{#if index > 0}
												<Button
													variant="ghost"
													size="icon-sm"
													onclick={() => removeColumn(column.id)}
													aria-label="Remove this column"
												>
													<XIcon />
												</Button>
											{/if}
										</div>

										<div
											class="max-h-[28rem] min-h-40 overflow-y-auto rounded-md border bg-muted/30 p-3 text-sm"
											aria-live="polite"
											aria-busy={run.running}
										>
											{#if run.reasoning}
												<details class="mb-2 text-xs text-muted-foreground" open={!run.output}>
													<summary class="cursor-pointer select-none">Reasoning</summary>
													<p class="mt-1 whitespace-pre-wrap">{run.reasoning}</p>
												</details>
											{/if}
											{#if run.output}
												<p class="whitespace-pre-wrap">{run.output}</p>
											{:else if run.running}
												<p class="flex items-center gap-2 text-muted-foreground">
													<Spinner />
													{run.reasoning ? 'Thinking…' : 'Waiting for the first token…'}
												</p>
											{:else if !run.error}
												<p class="text-muted-foreground">The answer streams in here.</p>
											{/if}
										</div>

										{#if run.error}
											<Notice tone="danger">{run.error}</Notice>
										{:else if run.stopped}
											<p class="text-xs text-muted-foreground">Stopped.</p>
										{:else if run.finish === 'length'}
											<p class="text-xs text-muted-foreground">
												Cut off at the max tokens limit.
											</p>
										{/if}

										<dl class="grid grid-cols-3 gap-x-3 gap-y-2 text-xs">
											<div>
												<dt class="text-muted-foreground">First token</dt>
												<dd class="tabular-nums">{formatMs(metrics?.ttftMs ?? null)}</dd>
											</div>
											<div>
												<dt class="text-muted-foreground">Total</dt>
												<dd class="tabular-nums">
													{run.running && run.timing
														? formatMs(now - run.timing.startedAt)
														: formatMs(metrics?.totalMs ?? null)}
												</dd>
											</div>
											<div>
												<dt class="text-muted-foreground">Speed</dt>
												<dd class="tabular-nums">{formatRate(metrics?.tokensPerSecond ?? null)}</dd>
											</div>
											<div>
												<dt class="text-muted-foreground">Tokens in</dt>
												<dd class="tabular-nums">{formatCount(metrics?.tokensIn ?? null)}</dd>
											</div>
											<div>
												<dt class="text-muted-foreground">Tokens out</dt>
												<dd class="tabular-nums">{formatCount(metrics?.tokensOut ?? null)}</dd>
											</div>
											<div>
												<dt class="text-muted-foreground">Cost</dt>
												<dd title={price.hint}>{price.text}</dd>
											</div>
										</dl>
									</section>
								{/each}
							</div>
						</Panel>
					{/if}
					<GatewayUrl url={area.gatewayBaseUrl} />
					<Snippets {input} />
				</div>
			</div>
		{/if}
	</AiGate>
</div>
