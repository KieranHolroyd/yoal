import type { HardwareExpectation } from '@yoal/core';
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

/** Where a route runs and roughly how fast (D463); computed on the server by `hardwareExpectation`. */
export type RouteHardware = HardwareExpectation;

export interface RouteChoice {
	route: string;
	tasks: string[];
	note: string;
	hardware?: RouteHardware;
	/** Non-blocking warning: a large model on a CPU-only server (D463). */
	warning?: string;
}

export interface RouteChoices {
	shared: RouteChoice[];
	servers: RouteChoice[];
	aliases: RouteChoice[];
	providers: Array<{
		name: string;
		kind: string;
		prefix: string;
		models: string[];
		hardware?: RouteHardware;
	}>;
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
	/** Expectation on a CPU server, the only kind the form starts today (D463). */
	hardware?: RouteHardware;
}

export interface AiFlowLogEntry {
	id: string;
	ts: number;
	severity: string;
	scopeName: string;
	source: string;
	body: string;
	model: string | null;
	status: string | null;
	durationMs: string | null;
	errorCode: string | null;
}

export interface AiRouteStatus {
	route: string;
	status: string;
	engine: string;
	tasks: string[];
	scope: 'dedicated' | 'shared';
}

export interface AiFlowInsights {
	queues: {
		queuedJobs: number;
		runningJobs: number;
		completedJobs: number;
		failedJobs: number;
		queuedItems: number;
		completedItems: number;
		failedItems: number;
		activeRules: number;
		totalRules: number;
		queuedRuns: number;
		approvedRuns: number;
		flaggedRuns: number;
		failedRuns: number;
	};
	servers: {
		ready: number;
		starting: number;
		stopped: number;
		failed: number;
		total: number;
		routes: AiRouteStatus[];
	};
	recentLogs: AiFlowLogEntry[];
	canReadLogs: boolean;
}

export function emptyAiFlowInsights(): AiFlowInsights {
	return {
		queues: {
			queuedJobs: 0,
			runningJobs: 0,
			completedJobs: 0,
			failedJobs: 0,
			queuedItems: 0,
			completedItems: 0,
			failedItems: 0,
			activeRules: 0,
			totalRules: 0,
			queuedRuns: 0,
			approvedRuns: 0,
			flaggedRuns: 0,
			failedRuns: 0
		},
		servers: {
			ready: 0,
			starting: 0,
			stopped: 0,
			failed: 0,
			total: 0,
			routes: []
		},
		recentLogs: [],
		canReadLogs: false
	};
}

export function formatDurationSpan(
	start: string | number | null | undefined,
	end: string | number | null | undefined
): string | null {
	if (start == null || end == null || start === '' || end === '') return null;
	const startMs = typeof start === 'number' ? start : Date.parse(start);
	const endMs = typeof end === 'number' ? end : Date.parse(end);
	const ms = endMs - startMs;
	if (!Number.isFinite(ms) || ms < 0) return null;
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.round((ms % 60_000) / 1000);
	return `${mins}m ${secs}s`;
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
				provider.models.map(
					(model): RouteChoice => ({
						route: `${provider.prefix}${model}`,
						tasks: [] as string[],
						note: provider.kind,
						hardware: provider.hardware
					})
				)
			)
		}
	].filter((group) => group.items.length > 0);
}

/**
 * The choice behind a route name as a caller would type it: exact, without the `<org>/` prefix
 * the gateway also accepts, or a provider model under a connection's prefix.
 */
export function findRoute(
	choices: RouteChoices,
	route: string
): Pick<RouteChoice, 'route' | 'hardware' | 'warning'> | null {
	const wanted = route.trim();
	if (!wanted) return null;
	const all = [...choices.shared, ...choices.servers, ...choices.aliases];
	const candidates = [wanted];
	const slash = wanted.indexOf('/');
	if (slash > 0) candidates.push(wanted.slice(slash + 1));
	for (const candidate of candidates) {
		const hit = all.find((choice) => choice.route === candidate);
		if (hit) return hit;
		const provider = choices.providers.find(
			(item) => candidate.startsWith(item.prefix) && candidate.length > item.prefix.length
		);
		if (provider) return { route: candidate, hardware: provider.hardware };
	}
	return null;
}

/** Warnings for alias targets that run a large model on CPU, one per distinct target (D463). */
export function aliasTargetWarnings(choices: RouteChoices, routes: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const route of routes) {
		const warning = findRoute(choices, route)?.warning;
		if (warning && !seen.has(warning)) {
			seen.add(warning);
			out.push(warning);
		}
	}
	return out;
}

/** Badge tone for a hardware expectation. */
export function hardwareTone(
	hardware: RouteHardware
): 'success' | 'info' | 'neutral' | 'warning' | 'danger' {
	if (hardware.device === 'provider') return 'info';
	if (hardware.device === 'gpu') return 'success';
	if (hardware.speed === 'very-slow') return 'danger';
	if (hardware.speed === 'slow') return 'warning';
	return 'neutral';
}

/** Option text suffix for native selects, which cannot hold a badge: ` · CPU — slow, ~10 tok/s`. */
export function hardwareSuffix(hardware: RouteHardware | undefined): string {
	if (!hardware) return '';
	const tps = hardware.approxTokensPerSecond ? `, ~${hardware.approxTokensPerSecond} tok/s` : '';
	return ` · ${hardware.label}${tps}`;
}
