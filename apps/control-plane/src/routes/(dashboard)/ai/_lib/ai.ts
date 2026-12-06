import type { Tone } from '#lib/status.js';

/** What the viewer may do in the AI area; computed once by the layout. */
export interface AiCan {
	read: boolean;
	catalogue: boolean;
	createServer: boolean;
	updateServer: boolean;
	deleteServer: boolean;
	exposeServer: boolean;
	keys: boolean;
	providers: boolean;
	policies: boolean;
	attachProjects: boolean;
}

export interface AiArea {
	enabled: boolean;
	gatewayBaseUrl: string;
	can: AiCan;
}

export interface RouteChoice {
	route: string;
	tasks: string[];
	note: string;
}

export interface RouteChoices {
	shared: RouteChoice[];
	servers: RouteChoice[];
	aliases: RouteChoice[];
	providers: Array<{ name: string; kind: string; prefix: string; models: string[] }>;
}

/** A ready model a server can be started from. */
export interface ModelChoice {
	name: string;
	scope: string;
	tasks: string[];
	engine: string;
	bytes: number;
	minMemoryMb: number;
	recommendedMemoryMb: number | null;
}

export const TASK_LABELS: Record<string, string> = {
	chat: 'Chat',
	embed: 'Embeddings',
	rerank: 'Rerank',
	transcribe: 'Speech to text',
	speak: 'Text to speech',
	read: 'Reading (OCR)',
	moderate: 'Moderation',
	detect: 'Detection'
};

export const TASK_ORDER = [
	'chat',
	'embed',
	'rerank',
	'read',
	'moderate',
	'detect',
	'transcribe',
	'speak'
];

export const ENGINE_LABELS: Record<string, string> = {
	vllm: 'vLLM',
	'llama.cpp': 'llama.cpp',
	tei: 'TEI',
	'yoal-tasks': 'Yoal tasks',
	'yoal-tasks-docling': 'Docling',
	whisper: 'Whisper',
	custom: 'Custom'
};

export const taskLabel = (task: string) => TASK_LABELS[task] ?? task;
export const engineLabel = (engine: string) => ENGINE_LABELS[engine] ?? engine;

const STATUS_TONES: Record<string, Tone> = {
	ready: 'success',
	completed: 'success',
	running: 'info',
	pending: 'info',
	queued: 'info',
	pulling: 'info',
	starting: 'info',
	sleeping: 'neutral',
	stopped: 'neutral',
	cancelled: 'neutral',
	deleting: 'warning',
	failed: 'danger'
};

/** Tones for AI server, job and run statuses, which the global vocabulary does not cover. */
export const aiStatusTone = (status: string): Tone => STATUS_TONES[status] ?? 'neutral';

export const IDLE_LABELS: Record<string, string> = {
	always: 'Always on',
	stop: 'Scale to zero',
	sleep: 'Sleep (GPU)'
};

/** Compact count: 1.2k, 3.4M. */
export function compact(value: number): string {
	if (value < 1000) return String(value);
	return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(
		value
	);
}

/** Route names grouped for a `<select>`; tasks narrow the list when given. */
export function routeGroups(choices: RouteChoices, task?: string) {
	const fits = (choice: RouteChoice) =>
		!task || choice.tasks.length === 0 || choice.tasks.includes(task);
	return [
		{ label: 'Shared models', items: choices.shared.filter(fits) },
		{ label: 'Your servers', items: choices.servers.filter(fits) },
		{ label: 'Aliases', items: choices.aliases.filter(fits) },
		{
			label: 'Provider models',
			items: choices.providers.flatMap((provider) =>
				provider.models.map((model) => ({
					route: `${provider.prefix}${model}`,
					tasks: [] as string[],
					note: provider.kind
				}))
			)
		}
	].filter((group) => group.items.length > 0);
}
