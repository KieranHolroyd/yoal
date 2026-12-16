import type { AiTask, AiUsageRecord } from '@yoal/contracts';

export interface UsageEvent {
	orgId: string;
	projectId: string | null;
	keyId: string | null;
	serverId: string | null;
	route: string;
	task: AiTask;
	error?: boolean;
	cacheHit?: boolean;
	inputTokens?: number;
	outputTokens?: number;
	cachedTokens?: number;
	images?: number;
	pages?: number;
	audioSeconds?: number;
	latencyMs?: number;
	ttftMs?: number;
	now?: number;
}

/**
 * In-memory hourly usage accumulator that flushes pre-aggregated counters to the control plane
 * every 10 s (docs/AI.md §7.5, AI16).
 */
export class GatewayUsageTracker {
	private readonly buckets = new Map<string, AiUsageRecord>();

	record(ev: UsageEvent): void {
		const hour = Math.floor((ev.now ?? Date.now()) / 3_600_000) * 3_600_000;
		const key = `${hour}|${ev.orgId}|${ev.projectId ?? ''}|${ev.keyId ?? ''}|${ev.serverId ?? ''}|${ev.route}|${ev.task}`;
		let row = this.buckets.get(key);
		if (!row) {
			row = {
				hour,
				orgId: ev.orgId,
				projectId: ev.projectId,
				keyId: ev.keyId,
				serverId: ev.serverId,
				route: ev.route,
				task: ev.task,
				requests: 0,
				errors: 0,
				cacheHits: 0,
				inputTokens: 0,
				outputTokens: 0,
				cachedTokens: 0,
				images: 0,
				pages: 0,
				audioSeconds: 0,
				latencyMsSum: 0,
				ttftMsSum: 0,
			};
			this.buckets.set(key, row);
		}
		row.requests += 1;
		if (ev.error) row.errors += 1;
		if (ev.cacheHit) row.cacheHits += 1;
		row.inputTokens += ev.inputTokens ?? 0;
		row.outputTokens += ev.outputTokens ?? 0;
		row.cachedTokens += ev.cachedTokens ?? 0;
		row.images += ev.images ?? 0;
		row.pages += ev.pages ?? 0;
		row.audioSeconds += ev.audioSeconds ?? 0;
		row.latencyMsSum += ev.latencyMs ?? 0;
		row.ttftMsSum += ev.ttftMs ?? 0;
	}

	drain(): AiUsageRecord[] {
		if (this.buckets.size === 0) return [];
		const records = [...this.buckets.values()];
		this.buckets.clear();
		return records;
	}
}
