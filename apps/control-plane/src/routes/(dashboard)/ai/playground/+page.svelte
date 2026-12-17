<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import BookmarkIcon from '@lucide/svelte/icons/bookmark';
	import DownloadIcon from '@lucide/svelte/icons/download';
	import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
	import KeyRoundIcon from '@lucide/svelte/icons/key-round';
	import PlayIcon from '@lucide/svelte/icons/play';
	import PlusIcon from '@lucide/svelte/icons/plus';
	import SquareIcon from '@lucide/svelte/icons/square';
	import Trash2Icon from '@lucide/svelte/icons/trash-2';
	import UploadIcon from '@lucide/svelte/icons/upload';
	import WorkflowIcon from '@lucide/svelte/icons/workflow';
	import XIcon from '@lucide/svelte/icons/x';
	import CopyButton from '#lib/components/yoal/CopyButton.svelte';
	import Notice from '#lib/components/yoal/Notice.svelte';
	import StatusBadge from '#lib/components/yoal/StatusBadge.svelte';
	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Field from '#lib/components/ui/field/index.js';
	import { Input } from '#lib/components/ui/input/index.js';
	import * as NativeSelect from '#lib/components/ui/native-select/index.js';
	import { Progress } from '#lib/components/ui/progress/index.js';
	import { Spinner } from '#lib/components/ui/spinner/index.js';
	import { Textarea } from '#lib/components/ui/textarea/index.js';
	import { toast } from '#lib/inbox/toast.js';
	import EmptyState from '../../_lib/EmptyState.svelte';
	import PageHeader from '../../_lib/PageHeader.svelte';
	import Panel from '../../_lib/Panel.svelte';
	import { formatRelative } from '../../_lib/format.js';
	import AiGate from '../_lib/AiGate.svelte';
	import GatewayUrl from '../_lib/GatewayUrl.svelte';
	import RecentAiLogs from '../_lib/RecentAiLogs.svelte';
	import RoutePicker from '../_lib/RoutePicker.svelte';
	import Snippets from '../_lib/Snippets.svelte';
	import { TASK_ORDER, aiStatusTone, routeGroups, taskLabel } from '../_lib/ai.js';
	import { invokeTask, type InvokeTask } from './_lib/invoke.js';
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
	const insights = $derived(data.insights);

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
	const DEFAULT_RERANK_DOCS =
		'Starter includes 10 GB storage and daily snapshots.\nPro includes automated backups, read replicas and priority support.\nHobby is intended for prototypes and local testing.';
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

	// Non-chat AI service inputs
	let uploadedFile = $state<File | null>(null);
	let filePreviewUrl = $state<string | null>(null);
	let dragOver = $state(false);
	let threshold = $state('');
	let detectLabels = $state('');
	let maxPages = $state('');
	let speakVoice = $state('');
	let speakSpeed = $state('');
	let rerankDocs = $state(DEFAULT_RERANK_DOCS);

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

	const selectedServerStatus = $derived(
		insights?.servers.routes.find((item) => item.route === model) ?? null
	);

	const isMediaTask = $derived(task === 'moderate' || task === 'detect' || task === 'read');
	const isUploadTask = $derived(isMediaTask || task === 'transcribe');
	const fileAccept = $derived(
		task === 'read'
			? 'image/*,application/pdf'
			: task === 'transcribe'
				? 'audio/*,.mp3,.wav,.m4a,.ogg,.flac,.webm'
				: 'image/*'
	);

	function setUploadedFile(file: File | null) {
		if (filePreviewUrl) {
			URL.revokeObjectURL(filePreviewUrl);
			filePreviewUrl = null;
		}
		uploadedFile = file;
		if (file && file.type.startsWith('image/')) {
			filePreviewUrl = URL.createObjectURL(file);
		}
	}

	function onFileChange(event: Event) {
		const inputEl = event.currentTarget as HTMLInputElement;
		setUploadedFile(inputEl.files?.[0] ?? null);
	}

	function onDrop(event: DragEvent) {
		event.preventDefault();
		dragOver = false;
		const file = event.dataTransfer?.files?.[0] ?? null;
		if (file) setUploadedFile(file);
	}

	function formatBytes(bytes: number): string {
		if (bytes < 1024) return `${bytes} B`;
		if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
		return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
	}

	const input = $derived({
		baseUrl: area.gatewayBaseUrl,
		model: model || 'yoal/nsfw',
		task,
		prompt: prompt.trim() || PROMPTS[task] || ''
	});
	const promptLabel = $derived(
		isMediaTask
			? 'Or paste a file URL'
			: task === 'rerank'
				? 'Query'
				: task === 'speak'
					? 'Text to speak'
					: task === 'embed'
						? 'Texts (one per line)'
						: 'Prompt'
	);

	// ---------------------------------------------------------------- streaming chat runs (D464)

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
	const invokeUrl = resolve('/(dashboard)/ai/playground/invoke');

	const modelOf = (column: Column, index: number) => (index === 0 ? model : column.model);
	const anyChatRunning = $derived(columns.some((column) => column.run.running));

	// ---------------------------------------------------------------- non-chat AI service runs

	interface TaskRun {
		running: boolean;
		stopped: boolean;
		error: string | null;
		startedAt: number | null;
		elapsedMs: number | null;
		requestId: string | null;
		task: InvokeTask | null;
		model: string | null;
		kind: 'json' | 'audio' | null;
		json: Record<string, unknown> | null;
		audioUrl: string | null;
		audioSeconds: number | null;
		imageUrl: string | null;
	}

	interface SessionHistoryEntry {
		id: number;
		at: number;
		task: string;
		model: string;
		ok: boolean;
		elapsedMs: number | null;
		summary: string;
		raw: string | null;
	}

	const emptyTaskRun = (): TaskRun => ({
		running: false,
		stopped: false,
		error: null,
		startedAt: null,
		elapsedMs: null,
		requestId: null,
		task: null,
		model: null,
		kind: null,
		json: null,
		audioUrl: null,
		audioSeconds: null,
		imageUrl: null
	});

	let taskRun = $state<TaskRun>(emptyTaskRun());
	let taskController: AbortController | null = null;
	let history = $state<SessionHistoryEntry[]>([]);
	let historyId = 1;
	let refreshingInsights = $state(false);

	const anyRunning = $derived(anyChatRunning || taskRun.running);

	/** Ticks while something runs, so elapsed time moves. */
	let now = $state(performance.now());
	$effect(() => {
		if (!anyRunning) return;
		const timer = setInterval(() => (now = performance.now()), 100);
		return () => clearInterval(timer);
	});

	function pushHistory(entry: Omit<SessionHistoryEntry, 'id' | 'at'>) {
		history = [{ id: historyId++, at: Date.now(), ...entry }, ...history].slice(0, 15);
	}

	async function refreshInsights() {
		refreshingInsights = true;
		try {
			await invalidateAll();
		} finally {
			refreshingInsights = false;
		}
	}

	function summarizeTaskJson(kind: InvokeTask, data: Record<string, unknown>): string {
		if (kind === 'moderate') {
			const first = (data.results as Array<{ flagged?: boolean; category_scores?: { sexual?: number } }> | undefined)?.[0];
			if (!first) return 'Completed';
			const pct = ((first.category_scores?.sexual ?? 0) * 100).toFixed(1);
			return `${first.flagged ? 'Flagged' : 'Safe'} · sexual ${pct}%`;
		}
		if (kind === 'detect') {
			const dets = (data.detections as unknown[] | undefined) ?? [];
			return `${dets.length} detection${dets.length === 1 ? '' : 's'}`;
		}
		if (kind === 'read') {
			const pages = (data.pages as Array<{ text?: string }> | undefined) ?? [];
			const text = pages.map((p) => p.text ?? '').join(' ').trim();
			return `${pages.length} page${pages.length === 1 ? '' : 's'}${text ? ` · ${text.slice(0, 80)}` : ''}`;
		}
		if (kind === 'transcribe') {
			const text = String(data.text ?? '').trim();
			return text ? text.slice(0, 100) : 'Transcribed';
		}
		if (kind === 'embed') {
			const items = (data.data as Array<{ embedding?: number[] }> | undefined) ?? [];
			const dims = items[0]?.embedding?.length ?? 0;
			return `${items.length} vector${items.length === 1 ? '' : 's'} × ${dims} dims`;
		}
		if (kind === 'rerank') {
			const results = (data.results as Array<{ relevance_score?: number }> | undefined) ?? [];
			const top = results[0]?.relevance_score;
			return `${results.length} ranked${top !== undefined ? ` · top ${(top * 100).toFixed(1)}%` : ''}`;
		}
		return 'Completed';
	}

	async function runTask() {
		if (task === 'chat') {
			runAll();
			return;
		}
		const activeTask = task as InvokeTask;
		if (!model.trim()) {
			toast.error('Select a model first.');
			return;
		}
		if (isMediaTask && !uploadedFile && !prompt.trim()) {
			toast.error('Upload a file or paste an image/document URL.');
			return;
		}
		if (activeTask === 'transcribe' && !uploadedFile) {
			toast.error('Upload an audio file to transcribe.');
			return;
		}
		if (activeTask === 'speak' && !(prompt.trim() || PROMPTS.speak)) {
			toast.error('Enter text to speak.');
			return;
		}

		taskController?.abort();
		const controller = new AbortController();
		taskController = controller;

		if (taskRun.audioUrl) URL.revokeObjectURL(taskRun.audioUrl);
		const previewImage =
			activeTask === 'moderate' || activeTask === 'detect' || activeTask === 'read'
				? filePreviewUrl ?? (prompt.trim() || null)
				: null;

		taskRun = {
			...emptyTaskRun(),
			running: true,
			startedAt: performance.now(),
			task: activeTask,
			model,
			imageUrl: previewImage
		};

		try {
			const docs = rerankDocs
				.split('\n')
				.map((line) => line.trim())
				.filter(Boolean);
			const labels = detectLabels
				.split(',')
				.map((s) => s.trim())
				.filter(Boolean);
			const result = await invokeTask({
				url: invokeUrl,
				signal: controller.signal,
				input: {
					task: activeTask,
					model,
					file: isUploadTask ? uploadedFile : null,
					url: isMediaTask && !uploadedFile ? prompt.trim() : undefined,
					text:
						activeTask === 'speak'
							? prompt.trim() || PROMPTS.speak
							: activeTask === 'embed'
								? prompt.trim() || PROMPTS.embed
								: activeTask === 'rerank'
									? prompt.trim() || PROMPTS.rerank
									: undefined,
					documents: activeTask === 'rerank' ? docs : undefined,
					threshold: numberIn(threshold, 0, 1),
					maxPages: numberIn(maxPages, 1, 50, true),
					labels: labels.length > 0 ? labels : undefined,
					voice: speakVoice.trim() || undefined,
					speed: numberIn(speakSpeed, 0.25, 4)
				}
			});
			if (result.aborted) {
				taskRun.stopped = true;
				return;
			}
			taskRun.elapsedMs = result.elapsedMs;
			taskRun.requestId = result.requestId;
			if (result.kind === 'audio') {
				taskRun.kind = 'audio';
				taskRun.audioUrl = URL.createObjectURL(result.blob);
				taskRun.audioSeconds = result.audioSeconds;
				pushHistory({
					task: activeTask,
					model,
					ok: true,
					elapsedMs: result.elapsedMs,
					summary: `Audio (${formatBytes(result.blob.size)}${result.audioSeconds ? ` · ${result.audioSeconds.toFixed(2)}s` : ''})`,
					raw: null
				});
			} else {
				taskRun.kind = 'json';
				taskRun.json = result.data;
				pushHistory({
					task: activeTask,
					model,
					ok: true,
					elapsedMs: result.elapsedMs,
					summary: summarizeTaskJson(activeTask, result.data),
					raw: JSON.stringify(result.data, null, 2)
				});
			}
			// Pull fresh logs & queue counts shortly after the run so gateway logs appear automatically.
			setTimeout(() => void refreshInsights(), 2500);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			taskRun.error = message;
			taskRun.elapsedMs = taskRun.startedAt ? Math.round(performance.now() - taskRun.startedAt) : null;
			pushHistory({
				task: activeTask,
				model,
				ok: false,
				elapsedMs: taskRun.elapsedMs,
				summary: message.slice(0, 140),
				raw: null
			});
			setTimeout(() => void refreshInsights(), 2500);
		} finally {
			taskRun.running = false;
			if (taskController === controller) taskController = null;
		}
	}

	function stopTask() {
		taskController?.abort();
	}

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
		if (id === undefined) taskController?.abort();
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
			const totalMs = run.timing && run.timing.endedAt ? Math.round(run.timing.endedAt - run.timing.startedAt) : null;
			pushHistory({
				task: 'chat',
				model: route,
				ok: !run.error && !run.stopped,
				elapsedMs: totalMs,
				summary: run.error
					? run.error.slice(0, 140)
					: run.output.trim().slice(0, 120) || (run.stopped ? 'Stopped' : 'Empty response'),
				raw: run.output || null
			});
		}
	}

	function runAll() {
		columns.forEach((column, index) => {
			const route = modelOf(column, index);
			if (route) void runColumn(column, route);
		});
	}

	function onPromptKey(event: KeyboardEvent) {
		if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			if (!anyRunning) {
				if (task === 'chat') runAll();
				else void runTask();
			}
		}
	}

	// Structured result accessors for non-chat renderers
	const moderationResults = $derived.by(() => {
		if (taskRun.task !== 'moderate' || !taskRun.json) return [];
		return (
			(taskRun.json.results as Array<{
				flagged: boolean;
				categories?: Record<string, boolean>;
				category_scores?: Record<string, number>;
				yoal?: { scores?: Record<string, number>; flagged_labels?: string[]; threshold?: number };
			}>) ?? []
		);
	});

	const detectResults = $derived.by(() => {
		if (taskRun.task !== 'detect' || !taskRun.json) return null;
		return {
			width: Number(taskRun.json.width ?? 0),
			height: Number(taskRun.json.height ?? 0),
			detections:
				(taskRun.json.detections as Array<{
					label: string;
					score: number;
					box: [number, number, number, number];
				}>) ?? []
		};
	});

	const readPages = $derived.by(() => {
		if (taskRun.task !== 'read' || !taskRun.json) return [];
		return (
			(taskRun.json.pages as Array<{
				index?: number;
				text?: string;
				markdown?: string;
				blocks?: unknown[];
			}>) ?? []
		);
	});

	const readCombinedText = $derived(
		readPages
			.map((p) => p.markdown ?? p.text ?? '')
			.filter(Boolean)
			.join('\n\n---\n\n')
	);

	const embedData = $derived.by(() => {
		if (taskRun.task !== 'embed' || !taskRun.json) return [];
		return (
			(taskRun.json.data as Array<{ index: number; embedding: number[] }>) ?? []
		);
	});

	const rerankResults = $derived.by(() => {
		if (taskRun.task !== 'rerank' || !taskRun.json) return [];
		return (
			(taskRun.json.results as Array<{
				index: number;
				relevance_score: number;
				document?: { text?: string };
			}>) ?? []
		);
	});

	onDestroy(() => {
		stop();
		if (filePreviewUrl) URL.revokeObjectURL(filePreviewUrl);
		if (taskRun.audioUrl) URL.revokeObjectURL(taskRun.audioUrl);
	});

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
		description="Test any AI service live — send images, PDFs, audio, or prompts straight through the gateway, inspect results and monitor queues and output logs."
	>
		<Button variant="outline" href={resolve('/(dashboard)/ai/automation')}>
			<WorkflowIcon />
			Queues & rules
		</Button>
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
			{#if insights}
				<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
					<div class="rounded-lg border bg-card px-3.5 py-2.5">
						<p class="text-xs text-muted-foreground">Selected route</p>
						<div class="mt-1 flex items-center justify-between gap-2">
							<span class="truncate font-mono text-sm font-medium">{model || '—'}</span>
							{#if selectedServerStatus}
								<StatusBadge
									status={selectedServerStatus.status}
									tone={aiStatusTone(selectedServerStatus.status)}
								/>
							{:else}
								<Badge variant="outline">route</Badge>
							{/if}
						</div>
					</div>
					<div class="rounded-lg border bg-card px-3.5 py-2.5">
						<p class="text-xs text-muted-foreground">Model servers</p>
						<p class="mt-1 text-sm font-medium tabular-nums">
							{insights.servers.ready}/{insights.servers.total} ready
							{#if insights.servers.starting > 0}
								<span class="text-xs text-muted-foreground">· {insights.servers.starting} starting</span>
							{/if}
							{#if insights.servers.stopped > 0}
								<span class="text-xs text-muted-foreground">· {insights.servers.stopped} idle</span>
							{/if}
						</p>
					</div>
					<div class="rounded-lg border bg-card px-3.5 py-2.5">
						<p class="text-xs text-muted-foreground">Batch job queue</p>
						<p class="mt-1 text-sm font-medium tabular-nums">
							{insights.queues.queuedJobs + insights.queues.runningJobs} active
							<span class="text-xs text-muted-foreground">
								· {insights.queues.queuedItems} pending items
							</span>
						</p>
					</div>
					<div class="rounded-lg border bg-card px-3.5 py-2.5">
						<p class="text-xs text-muted-foreground">Upload pipelines</p>
						<p class="mt-1 text-sm font-medium tabular-nums">
							{insights.queues.activeRules}/{insights.queues.totalRules} rules on
							<span class="text-xs text-muted-foreground">
								· {insights.queues.queuedRuns} queued · {insights.queues.flaggedRuns} flagged
							</span>
						</p>
					</div>
				</div>
			{/if}

			<div class="grid gap-6 lg:grid-cols-[24rem_1fr]">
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

						{#if isUploadTask}
							<Field.Field>
								<Field.Label for="pg-file">
									{task === 'transcribe'
										? 'Audio file'
										: task === 'read'
											? 'Image or PDF file'
											: 'Image file'}
								</Field.Label>
								<div
									role="region"
									aria-label="File upload dropzone"
									ondragover={(e) => {
										e.preventDefault();
										dragOver = true;
									}}
									ondragleave={() => (dragOver = false)}
									ondrop={onDrop}
									class="rounded-md border border-dashed p-3 text-center transition-colors {dragOver
										? 'border-primary bg-primary/5'
										: 'border-border bg-muted/20'}"
								>
									{#if uploadedFile}
										<div class="space-y-2">
											{#if filePreviewUrl}
												<img
													src={filePreviewUrl}
													alt={uploadedFile.name}
													class="mx-auto max-h-40 rounded border object-contain"
												/>
											{/if}
											<div class="flex items-center justify-between gap-2 text-left text-xs">
												<div class="min-w-0">
													<p class="truncate font-mono font-medium">{uploadedFile.name}</p>
													<p class="text-muted-foreground">
														{uploadedFile.type || 'application/octet-stream'} · {formatBytes(
															uploadedFile.size
														)}
													</p>
												</div>
												<Button
													variant="ghost"
													size="icon-sm"
													onclick={() => setUploadedFile(null)}
													aria-label="Remove file"
												>
													<XIcon />
												</Button>
											</div>
										</div>
									{:else}
										<label
											for="pg-file"
											class="flex cursor-pointer flex-col items-center gap-1.5 py-2 text-xs text-muted-foreground"
										>
											<UploadIcon class="size-5" />
											<span>Drop a file here or <span class="text-foreground underline">browse</span></span>
											<span class="text-[11px]">Up to 15 MiB</span>
										</label>
									{/if}
									<input
										id="pg-file"
										type="file"
										accept={fileAccept}
										onchange={onFileChange}
										class="sr-only"
									/>
								</div>
							</Field.Field>
						{/if}

						{#if task !== 'transcribe'}
							<Field.Field>
								<Field.Label for="pg-prompt">{promptLabel}</Field.Label>
								<Textarea
									id="pg-prompt"
									bind:value={prompt}
									rows={isMediaTask ? 2 : 4}
									placeholder={PROMPTS[task]}
									onkeydown={onPromptKey}
								/>
								<Field.Description>
									{task === 'chat'
										? '⌘/Ctrl + Enter runs every column.'
										: isMediaTask
											? 'Used when no file is uploaded above.'
											: '⌘/Ctrl + Enter runs the request.'}
								</Field.Description>
							</Field.Field>
						{/if}

						{#if task === 'moderate'}
							<Field.Field>
								<Field.Label for="pg-threshold">Flag threshold (0–1)</Field.Label>
								<Input
									id="pg-threshold"
									type="number"
									min="0"
									max="1"
									step="0.05"
									bind:value={threshold}
									placeholder="0.7"
								/>
							</Field.Field>
						{:else if task === 'detect'}
							<div class="grid grid-cols-2 gap-3">
								<Field.Field>
									<Field.Label for="pg-threshold">Threshold</Field.Label>
									<Input
										id="pg-threshold"
										type="number"
										min="0"
										max="1"
										step="0.05"
										bind:value={threshold}
										placeholder="0.4"
									/>
								</Field.Field>
								<Field.Field>
									<Field.Label for="pg-labels">Labels filter</Field.Label>
									<Input
										id="pg-labels"
										bind:value={detectLabels}
										placeholder="optional, comma list"
									/>
								</Field.Field>
							</div>
						{:else if task === 'read'}
							<Field.Field>
								<Field.Label for="pg-max-pages">Max PDF pages</Field.Label>
								<Input
									id="pg-max-pages"
									type="number"
									min="1"
									max="50"
									step="1"
									bind:value={maxPages}
									placeholder="50"
								/>
							</Field.Field>
						{:else if task === 'speak'}
							<div class="grid grid-cols-2 gap-3">
								<Field.Field>
									<Field.Label for="pg-voice">Voice</Field.Label>
									<Input id="pg-voice" bind:value={speakVoice} placeholder="af_heart" />
								</Field.Field>
								<Field.Field>
									<Field.Label for="pg-speed">Speed</Field.Label>
									<Input
										id="pg-speed"
										type="number"
										min="0.25"
										max="4"
										step="0.1"
										bind:value={speakSpeed}
										placeholder="1.0"
									/>
								</Field.Field>
							</div>
						{:else if task === 'rerank'}
							<Field.Field>
								<Field.Label for="pg-docs">Passages (one per line)</Field.Label>
								<Textarea id="pg-docs" bind:value={rerankDocs} rows={4} />
							</Field.Field>
						{:else if task === 'chat'}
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
						{/if}

						<div class="flex gap-2">
							{#if task === 'chat'}
								{#if anyChatRunning}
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
							{:else if taskRun.running}
								<Button variant="outline" class="flex-1" onclick={stopTask}>
									<SquareIcon />
									Stop
								</Button>
							{:else}
								<Button class="flex-1" onclick={runTask}>
									<PlayIcon />
									Run {taskLabel(task).toLowerCase()}
								</Button>
							{/if}
						</div>

						{#if task === 'chat'}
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
					{:else}
						<Panel title="Result">
							{#snippet actions()}
								{#if taskRun.elapsedMs !== null || taskRun.running}
									<span class="font-mono text-xs text-muted-foreground tabular-nums">
										{taskRun.running && taskRun.startedAt
											? formatMs(now - taskRun.startedAt)
											: formatMs(taskRun.elapsedMs)}
									</span>
								{/if}
							{/snippet}

							{#if taskRun.running}
								<div class="flex items-center gap-2 py-8 text-sm text-muted-foreground">
									<Spinner />
									<span>Running {taskLabel(task).toLowerCase()} on <code class="font-mono">{model}</code>…</span>
								</div>
							{:else if taskRun.error}
								<Notice tone="danger">{taskRun.error}</Notice>
							{:else if taskRun.stopped}
								<p class="text-sm text-muted-foreground">Stopped.</p>
							{:else if !taskRun.kind}
								<p class="py-6 text-sm text-muted-foreground">
									{isMediaTask
										? 'Upload an image (or paste a URL) on the left and click Run to test the endpoint live.'
										: task === 'transcribe'
											? 'Upload an audio clip on the left and click Run to transcribe it.'
											: 'Fill in the request on the left and click Run to see the live response here.'}
								</p>
							{:else if taskRun.kind === 'audio' && taskRun.audioUrl}
								<div class="space-y-3">
									<audio controls src={taskRun.audioUrl} class="w-full"></audio>
									<div class="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
										<span>
											Model: <code class="font-mono">{taskRun.model}</code>
											{#if taskRun.audioSeconds}· {taskRun.audioSeconds.toFixed(2)}s audio{/if}
											{#if taskRun.requestId}· <code class="font-mono">{taskRun.requestId}</code>{/if}
										</span>
										<Button
											variant="outline"
											size="sm"
											href={taskRun.audioUrl}
											download={`${taskRun.model ?? 'speech'}.wav`}
										>
											<DownloadIcon />
											Download WAV
										</Button>
									</div>
								</div>
							{:else if taskRun.task === 'moderate' && moderationResults.length > 0}
								<div class="space-y-4">
									{#each moderationResults as res, idx (idx)}
										{@const scores = res.yoal?.scores ?? res.category_scores ?? {}}
										<div class="space-y-3 rounded-md border p-3.5">
											<div class="flex items-center justify-between gap-2">
												<div class="flex items-center gap-2">
													<StatusBadge
														status={res.flagged ? 'flagged' : 'safe'}
														tone={res.flagged ? 'danger' : 'success'}
													/>
													{#if res.yoal?.threshold !== undefined}
														<span class="text-xs text-muted-foreground">
															threshold {(res.yoal.threshold * 100).toFixed(0)}%
														</span>
													{/if}
												</div>
												{#if taskRun.requestId}
													<span class="font-mono text-xs text-muted-foreground"
														>{taskRun.requestId}</span
													>
												{/if}
											</div>
											<div class="space-y-2">
												{#each Object.entries(scores) as [label, score] (label)}
													<div class="space-y-1">
														<div class="flex justify-between text-xs">
															<span class="font-mono">{label}</span>
															<span class="tabular-nums">{(score * 100).toFixed(2)}%</span>
														</div>
														<Progress value={Math.round(score * 100)} max={100} />
													</div>
												{/each}
											</div>
										</div>
									{/each}
								</div>
							{:else if taskRun.task === 'detect' && detectResults}
								<div class="space-y-4">
									{#if taskRun.imageUrl && detectResults.width > 0 && detectResults.height > 0}
										<div class="relative mx-auto w-fit overflow-hidden rounded-md border bg-muted/20">
											<img
												src={taskRun.imageUrl}
												alt="Detection preview"
												class="block max-h-80 w-auto"
											/>
											<svg
												viewBox={`0 0 ${detectResults.width} ${detectResults.height}`}
												class="pointer-events-none absolute inset-0 size-full"
											>
												{#each detectResults.detections as det, idx (idx)}
													{@const [x1, y1, x2, y2] = det.box}
													<rect
														x={x1}
														y={y1}
														width={Math.max(0, x2 - x1)}
														height={Math.max(0, y2 - y1)}
														fill="none"
														stroke="hsl(var(--destructive))"
														stroke-width={Math.max(2, detectResults.width / 250)}
													/>
												{/each}
											</svg>
										</div>
									{/if}
									{#if detectResults.detections.length === 0}
										<p class="text-sm text-muted-foreground">No detections above threshold.</p>
									{:else}
										<ul class="divide-y rounded-md border text-xs">
											{#each detectResults.detections as det, idx (idx)}
												<li class="flex items-center justify-between gap-2 px-3 py-2">
													<span class="font-mono font-medium">{det.label}</span>
													<span class="font-mono text-muted-foreground">
														[{det.box.map((n) => Math.round(n)).join(', ')}]
													</span>
													<Badge variant="secondary" class="tabular-nums">
														{(det.score * 100).toFixed(1)}%
													</Badge>
												</li>
											{/each}
										</ul>
									{/if}
								</div>
							{:else if taskRun.task === 'read'}
								<div class="space-y-3">
									<div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
										<span>{readPages.length} page{readPages.length === 1 ? '' : 's'} extracted</span>
										{#if readCombinedText}
											<CopyButton value={readCombinedText} label="Copy text" />
										{/if}
									</div>
									<pre
										class="max-h-96 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-xs whitespace-pre-wrap">{readCombinedText || '(no text detected)'}</pre>
								</div>
							{:else if taskRun.task === 'transcribe' && taskRun.json}
								{@const text = String(taskRun.json.text ?? '')}
								<div class="space-y-3">
									<div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
										<span>
											{#if taskRun.json.language}Language: {taskRun.json.language}{/if}
											{#if taskRun.json.duration}
												· {Number(taskRun.json.duration).toFixed(2)}s
											{/if}
										</span>
										{#if text}<CopyButton value={text} label="Copy transcript" />{/if}
									</div>
									<p class="rounded-md border bg-muted/30 p-3 text-sm whitespace-pre-wrap">
										{text || '(empty transcript)'}
									</p>
								</div>
							{:else if taskRun.task === 'embed'}
								<div class="space-y-3">
									<div class="flex items-center justify-between gap-2 text-xs text-muted-foreground">
										<span>
											{embedData.length} vector{embedData.length === 1 ? '' : 's'}
											{#if embedData[0]?.embedding}· {embedData[0].embedding.length} dimensions{/if}
										</span>
										{#if taskRun.json}
											<CopyButton value={JSON.stringify(taskRun.json, null, 2)} label="Copy JSON" />
										{/if}
									</div>
									<ul class="space-y-2 text-xs">
										{#each embedData as item (item.index)}
											<li class="rounded-md border bg-muted/30 p-2.5 font-mono">
												[{item.index}] [{item.embedding
													.slice(0, 8)
													.map((v) => v.toFixed(4))
													.join(', ')}{item.embedding.length > 8 ? ', …' : ''}]
											</li>
										{/each}
									</ul>
								</div>
							{:else if taskRun.task === 'rerank'}
								<ul class="space-y-2">
									{#each rerankResults as item (item.index)}
										<li class="space-y-1.5 rounded-md border p-3 text-xs">
											<div class="flex items-center justify-between gap-2">
												<span class="font-mono text-muted-foreground">#{item.index + 1}</span>
												<Badge variant="secondary" class="tabular-nums">
													{(item.relevance_score * 100).toFixed(2)}%
												</Badge>
											</div>
											{#if item.document?.text}
												<p class="text-sm">{item.document.text}</p>
											{/if}
											<Progress value={Math.max(0, Math.min(100, Math.round(item.relevance_score * 100)))} max={100} />
										</li>
									{/each}
								</ul>
							{/if}

							{#if taskRun.kind === 'json' && taskRun.json}
								<details class="mt-4 border-t pt-3 text-xs">
									<summary class="cursor-pointer select-none text-muted-foreground hover:text-foreground">
										Raw JSON response
									</summary>
									<pre
										class="mt-2 max-h-72 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-[11px]">{JSON.stringify(taskRun.json, null, 2)}</pre>
								</details>
							{/if}
						</Panel>
					{/if}

					{#if history.length > 0}
						<Panel title="Previous runs (this session)" count={history.length} flush>
							<ul class="divide-y">
								{#each history as item (item.id)}
									<li class="px-4 py-2.5 text-xs">
										<div class="flex flex-wrap items-center gap-2">
											<StatusBadge
												status={item.ok ? 'ok' : 'error'}
												tone={item.ok ? 'success' : 'danger'}
											/>
											<Badge variant="outline" class="h-5 px-1.5 font-mono text-[10px]">
												{item.task}
											</Badge>
											<span class="font-mono font-medium">{item.model}</span>
											{#if item.elapsedMs !== null}
												<span class="text-muted-foreground tabular-nums"
													>{formatMs(item.elapsedMs)}</span
												>
											{/if}
											<span class="ml-auto text-muted-foreground">{formatRelative(item.at)}</span>
										</div>
										<p class="mt-1 truncate text-muted-foreground">{item.summary}</p>
										{#if item.raw}
											<details class="mt-1">
												<summary class="cursor-pointer select-none text-[11px] text-muted-foreground">
													Show output
												</summary>
												<pre
													class="mt-1 max-h-48 overflow-auto rounded border bg-muted/30 p-2 font-mono text-[11px] whitespace-pre-wrap">{item.raw}</pre>
											</details>
										{/if}
									</li>
								{/each}
							</ul>
						</Panel>
					{/if}

					{#if insights}
						<RecentAiLogs
							logs={insights.recentLogs}
							canRead={insights.canReadLogs}
							onRefresh={refreshInsights}
							refreshing={refreshingInsights}
						/>
					{/if}

					<GatewayUrl url={area.gatewayBaseUrl} />
					<Snippets {input} />
				</div>
			</div>
		{/if}
	</AiGate>
</div>
