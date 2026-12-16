import type { RouteChoices } from '../../_lib/ai.js';
import type { StreamUsage } from './sse.js';

/**
 * Per-column numbers for the playground's compare view (D464): time to first token, total time,
 * tokens in and out (from the stream's usage chunk), output tokens per second and cost.
 *
 * Cost is shown only where a price is known, and Yoal stores none: it does not price the models it
 * runs (docs/AI.md §7.4.1) and keeps no provider price list. So local routes say "local" and
 * provider routes say "—"; when prices land, `cost` is the one place to change.
 */

export interface RunTiming {
	startedAt: number;
	firstTokenAt: number | null;
	endedAt: number | null;
}

export interface RunMetrics {
	ttftMs: number | null;
	totalMs: number | null;
	tokensIn: number | null;
	tokensOut: number | null;
	tokensPerSecond: number | null;
}

export function runMetrics(timing: RunTiming, usage: StreamUsage | null, now = Date.now()): RunMetrics {
	const end = timing.endedAt ?? now;
	const ttftMs = timing.firstTokenAt === null ? null : Math.max(0, timing.firstTokenAt - timing.startedAt);
	const totalMs = timing.endedAt === null ? null : Math.max(0, timing.endedAt - timing.startedAt);
	const tokensOut = usage?.completionTokens ?? null;
	let tokensPerSecond: number | null = null;
	if (tokensOut !== null && timing.firstTokenAt !== null && timing.endedAt !== null) {
		// Generation speed: the first token is the prompt's cost, the rest arrive at this rate.
		const seconds = (end - timing.firstTokenAt) / 1000;
		if (seconds > 0 && tokensOut > 1) tokensPerSecond = (tokensOut - 1) / seconds;
	}
	return {
		ttftMs,
		totalMs,
		tokensIn: usage?.promptTokens ?? null,
		tokensOut,
		tokensPerSecond
	};
}

export type CostKind = 'local' | 'provider' | 'unknown';

/** What kind of route a column calls, for the cost cell. */
export function costKind(choices: RouteChoices, route: string): CostKind {
	const name = route.trim();
	if (!name) return 'unknown';
	if (choices.aliases.some((item) => item.route === name)) return 'unknown';
	if ([...choices.shared, ...choices.servers].some((item) => item.route === name)) return 'local';
	if (choices.providers.some((item) => name.startsWith(item.prefix))) return 'provider';
	return 'unknown';
}

export function cost(kind: CostKind): { text: string; hint: string } {
	switch (kind) {
		case 'local':
			return {
				text: 'local',
				hint: 'Runs on your own nodes. Yoal does not price local models.'
			};
		case 'provider':
			return {
				text: '—',
				hint: 'No price is stored for provider models; the provider bills you directly.'
			};
		default:
			return { text: '—', hint: 'Price unknown: an alias may land on any of its targets.' };
	}
}

export function formatMs(ms: number | null): string {
	if (ms === null) return '—';
	if (ms < 1000) return `${Math.round(ms)} ms`;
	return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

export function formatRate(perSecond: number | null): string {
	if (perSecond === null) return '—';
	return `${perSecond < 10 ? perSecond.toFixed(1) : Math.round(perSecond)} tok/s`;
}

export function formatCount(value: number | null): string {
	return value === null ? '—' : value.toLocaleString('en');
}
