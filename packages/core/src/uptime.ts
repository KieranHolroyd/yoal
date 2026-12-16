import {
	UPTIME_CONTROL_LOCATION,
	UPTIME_PROBE_CAPABILITY,
	agentUptimeResultsSchema,
	alertRuleInputSchema,
	isUptimeAlertKind,
	judgeUptimeResponse,
	uptimeLimits,
	type AgentUptimeCheck,
	type AgentUptimeResults,
	type AlertRuleSpec,
	type UptimeCheck,
	type UptimeDay,
	type UptimeLocationOption,
	type UptimeProbeOutcome,
	type UptimeReport,
} from '@yoal/contracts';
import { nodeHasCapability } from './capability-gate.ts';
import type { CoreContext } from './context.ts';
import { EgressError, egressFetch, egressProblem, type EgressSeams } from './egress.ts';
import { ValidationError } from './errors.ts';
import { parseJson } from './util.ts';

/**
 * Uptime checks (docs/ALERTS.md §9, D423–D424): an alert rule kind that requests a URL from the
 * control plane or from chosen nodes' agents, so an outage is seen from outside the edge.
 *
 * Each location is one series of the rule: 1 when the last probe passed, 0 when it failed, no data
 * when a node has not reported. The control plane probes during the rule's evaluation; agents
 * fetch the checks placed on their node and post results, which the next evaluation reads. Every
 * probe lands in `check_results` (14 days) and a daily rollup per location (`check_daily`, 400
 * days) that the uptime charts and status pages read.
 */

const DAY_MS = 86_400_000;
/** A node result older than this many intervals (plus slack) is no data. */
const NODE_RESULT_FRESH_INTERVALS = 2;
const NODE_RESULT_SLACK_MS = 30_000;

export interface UptimeSeries {
	labels: Record<string, string>;
	value: number | null;
	/** The failure reason, for notifications. */
	note: string | null;
}

interface RuleRow {
	id: string;
	org_id: string;
	name: string;
	spec_json: string;
	enabled: number;
}

interface NodeRow {
	id: string;
	name: string;
	status: string;
	capabilities_json: string | null;
}

export const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** Probe once. Never throws: a refused or failed request is a failed probe with its reason. */
export async function probeUptime(check: UptimeCheck, seams: EgressSeams = {}, now: () => number = Date.now): Promise<UptimeProbeOutcome> {
	const started = now();
	try {
		const response = await egressFetch(
			check.url,
			{
				method: check.method,
				headers: { 'user-agent': 'Yoal-Uptime/1 (+https://yoal.dev)', accept: '*/*' },
				...(check.method === 'POST' ? { body: '' } : {}),
				signal: AbortSignal.timeout(check.timeoutSeconds * 1000),
			},
			seams,
		);
		let body: string | null = null;
		if (check.bodyContains && check.method !== 'HEAD') body = await readCapped(response, uptimeLimits.bodyBytes);
		else await response.body?.cancel().catch(() => undefined);
		const latencyMs = Math.max(0, now() - started);
		const problem = judgeUptimeResponse(check, response.status, body);
		return { ok: problem === null, status: response.status, latencyMs, error: problem };
	} catch (error) {
		const err = error as Error;
		const reason =
			error instanceof EgressError
				? err.message
				: err?.name === 'TimeoutError' || err?.name === 'AbortError'
					? `Timed out after ${check.timeoutSeconds} s`
					: `Could not connect: ${(err?.message ?? String(error)).slice(0, 200)}`;
		return { ok: false, status: null, latencyMs: null, error: reason };
	}
}

async function readCapped(response: Response, limit: number): Promise<string> {
	const reader = response.body?.getReader();
	if (!reader) return '';
	const chunks: Uint8Array[] = [];
	let size = 0;
	while (size < limit) {
		const { done, value } = await reader.read();
		if (done || !value) break;
		chunks.push(value);
		size += value.byteLength;
	}
	await reader.cancel().catch(() => undefined);
	return new TextDecoder().decode(Buffer.concat(chunks).subarray(0, limit));
}

export class UptimeService {
	/** Test seams for the control plane's probes. */
	seams: EgressSeams = {};

	constructor(private readonly ctx: CoreContext) {}

	#nodes(): NodeRow[] {
		try {
			return this.ctx.sqlite.query<NodeRow, []>('SELECT id, name, status, capabilities_json FROM nodes ORDER BY name').all();
		} catch {
			return [];
		}
	}

	locationLabel(location: string, nodes: NodeRow[] = this.#nodes()): string {
		if (location === UPTIME_CONTROL_LOCATION) return 'Control plane';
		const id = location.slice('node:'.length);
		return nodes.find((node) => node.id === id)?.name ?? id;
	}

	/** Where a check can run: the control plane, and nodes whose agent runs uptime probes. */
	locationOptions(): UptimeLocationOption[] {
		return [
			{ location: UPTIME_CONTROL_LOCATION, label: 'Control plane', available: true },
			...this.#nodes().map((node) => {
				const capable = nodeHasCapability({ capabilitiesJson: node.capabilities_json }, UPTIME_PROBE_CAPABILITY);
				return {
					location: `node:${node.id}`,
					label: node.name,
					available: capable,
					...(capable ? {} : { reason: 'This node’s agent is too old to run uptime probes; update it first.' }),
				};
			}),
		];
	}

	/** Save-time checks: the URL's destination and that every node location exists. */
	validate(check: UptimeCheck): void {
		const problem = egressProblem(check.url);
		if (problem) throw new ValidationError(problem, [{ path: ['uptime', 'url'], message: problem }]);
		const nodes = this.#nodes();
		for (const location of check.locations) {
			if (location === UPTIME_CONTROL_LOCATION) continue;
			const id = location.slice('node:'.length);
			const node = nodes.find((row) => row.id === id);
			if (!node) throw new ValidationError(`Node ${id} does not exist.`, [{ path: ['uptime', 'locations'], message: `Unknown node ${id}` }]);
			if (!nodeHasCapability({ capabilitiesJson: node.capabilities_json }, UPTIME_PROBE_CAPABILITY))
				throw new ValidationError(`${node.name}’s agent does not run uptime probes yet; update it or pick another location.`, [
					{ path: ['uptime', 'locations'], message: 'Agent too old' },
				]);
		}
		if (new Set(check.locations).size !== check.locations.length) throw new ValidationError('Each location can be listed once.');
	}

	/**
	 * The rule's series now. The control plane probes (and records when `ruleId` is a saved rule's
	 * evaluation); node locations read the newest result their agent posted.
	 */
	async observe(ruleId: string | null, spec: Pick<AlertRuleSpec, 'uptime' | 'intervalSeconds'>, now: number): Promise<UptimeSeries[]> {
		const check = spec.uptime;
		if (!check) return [];
		const out: UptimeSeries[] = [];
		for (const location of check.locations) {
			if (location === UPTIME_CONTROL_LOCATION) {
				const outcome = await probeUptime(check, this.seams, this.ctx.now);
				if (ruleId) this.record(ruleId, location, now, outcome);
				out.push({ labels: { location }, value: outcome.ok ? 1 : 0, note: outcome.error });
				continue;
			}
			const freshMs = spec.intervalSeconds * 1000 * NODE_RESULT_FRESH_INTERVALS + NODE_RESULT_SLACK_MS;
			const latest = ruleId
				? this.ctx.sqlite
						.query<{ at: number; ok: number; error: string | null }, [string, string, number]>(
							'SELECT at, ok, error FROM check_results WHERE rule_id = ? AND location = ? AND at >= ? ORDER BY at DESC LIMIT 1',
						)
						.get(ruleId, location, now - freshMs)
				: null;
			out.push(latest ? { labels: { location }, value: latest.ok ? 1 : 0, note: latest.error } : { labels: { location }, value: null, note: 'No result from the node’s agent' });
		}
		return out;
	}

	/** Store one probe and fold it into the day's rollup. */
	record(ruleId: string, location: string, at: number, outcome: UptimeProbeOutcome): void {
		const write = this.ctx.sqlite.transaction(() => {
			const inserted = this.ctx.sqlite.run(
				'INSERT OR IGNORE INTO check_results (rule_id, location, at, ok, status, latency_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
				[ruleId, location, at, outcome.ok ? 1 : 0, outcome.status, outcome.latencyMs, outcome.error?.slice(0, 500) ?? null],
			);
			if (inserted.changes === 0) return;
			this.ctx.sqlite.run(
				`INSERT INTO check_daily (rule_id, location, day, total, up, latency_sum, latency_n) VALUES (?, ?, ?, 1, ?, ?, ?)
				ON CONFLICT(rule_id, location, day) DO UPDATE SET total = total + 1, up = up + excluded.up,
					latency_sum = latency_sum + excluded.latency_sum, latency_n = latency_n + excluded.latency_n`,
				[ruleId, location, dayOf(at), outcome.ok ? 1 : 0, outcome.latencyMs ?? 0, outcome.latencyMs === null ? 0 : 1],
			);
		});
		write();
	}

	// --- agents -------------------------------------------------------------------------------

	#uptimeRules(): Array<{ row: RuleRow; spec: AlertRuleSpec }> {
		const rows = this.ctx.sqlite.query<RuleRow, []>("SELECT id, org_id, name, spec_json, enabled FROM alert_rules WHERE enabled = 1 AND spec_json LIKE '%\"uptime\"%'").all();
		const out: Array<{ row: RuleRow; spec: AlertRuleSpec }> = [];
		for (const row of rows) {
			const parsed = alertRuleInputSchema.safeParse({ ...parseJson<Record<string, unknown>>(row.spec_json, {}), name: row.name, enabled: true });
			if (parsed.success && isUptimeAlertKind(parsed.data.kind) && parsed.data.uptime) out.push({ row, spec: parsed.data });
		}
		return out;
	}

	/** The checks placed on a node (`GET /api/agent/uptime`). */
	agentChecks(nodeId: string): AgentUptimeCheck[] {
		const location = `node:${nodeId}`;
		return this.#uptimeRules()
			.filter(({ spec }) => spec.uptime!.locations.includes(location))
			.map(({ row, spec }) => ({
				ruleId: row.id,
				url: spec.uptime!.url,
				method: spec.uptime!.method,
				expectedStatus: spec.uptime!.expectedStatus,
				bodyContains: spec.uptime!.bodyContains,
				timeoutSeconds: spec.uptime!.timeoutSeconds,
				intervalSeconds: spec.intervalSeconds,
			}));
	}

	/** Results an agent posts; only rules placed on that node are accepted. */
	agentResults(nodeId: string, input: AgentUptimeResults): { accepted: number } {
		const parsed = agentUptimeResultsSchema.parse(input);
		const location = `node:${nodeId}`;
		const allowed = new Set(this.agentChecks(nodeId).map((check) => check.ruleId));
		const now = this.ctx.now();
		let accepted = 0;
		for (const result of parsed.results) {
			if (!allowed.has(result.ruleId)) continue;
			// A node clock far off is clamped to the receipt time, so freshness stays meaningful.
			const at = Math.abs(result.at - now) > 5 * 60_000 ? now : result.at;
			this.record(result.ruleId, location, at, { ok: result.ok, status: result.status, latencyMs: result.latencyMs, error: result.error });
			accepted++;
		}
		return { accepted };
	}

	// --- reads ---------------------------------------------------------------------------------

	/** Daily uptime across all locations of a rule, `days` long ending today (UTC), oldest first. */
	days(ruleId: string, days: number, now: number): UptimeDay[] {
		const from = dayOf(now - (days - 1) * DAY_MS);
		const rows = this.ctx.sqlite
			.query<{ day: string; total: number; up: number; latency_sum: number; latency_n: number }, [string, string]>(
				'SELECT day, sum(total) AS total, sum(up) AS up, sum(latency_sum) AS latency_sum, sum(latency_n) AS latency_n FROM check_daily WHERE rule_id = ? AND day >= ? GROUP BY day',
			)
			.all(ruleId, from);
		const byDay = new Map(rows.map((row) => [row.day, row]));
		const out: UptimeDay[] = [];
		for (let index = days - 1; index >= 0; index--) {
			const day = dayOf(now - index * DAY_MS);
			const row = byDay.get(day);
			out.push({
				day,
				total: row?.total ?? 0,
				up: row?.up ?? 0,
				uptime: row && row.total > 0 ? row.up / row.total : null,
				avgLatencyMs: row && row.latency_n > 0 ? Math.round(row.latency_sum / row.latency_n) : null,
			});
		}
		return out;
	}

	/** Uptime over the last `ms` from raw results (precise for a day or a week). */
	#ratio(ruleId: string, since: number): number | null {
		const row = this.ctx.sqlite
			.query<{ total: number; up: number | null }, [string, number]>('SELECT count(*) AS total, sum(ok) AS up FROM check_results WHERE rule_id = ? AND at >= ?')
			.get(ruleId, since);
		return row && row.total > 0 ? (row.up ?? 0) / row.total : null;
	}

	#dailyRatio(days: UptimeDay[]): number | null {
		const total = days.reduce((sum, day) => sum + day.total, 0);
		return total > 0 ? days.reduce((sum, day) => sum + day.up, 0) / total : null;
	}

	/** The rule page's uptime section. `hours` of raw points (at most 14 days). */
	report(rule: { id: string; spec: AlertRuleSpec }, hours: number, now: number): UptimeReport {
		const nodes = this.#nodes();
		const since = now - Math.min(Math.max(hours, 1), uptimeLimits.rawRetentionDays * 24) * 3_600_000;
		const points = this.ctx.sqlite
			.query<{ at: number; location: string; ok: number; latency_ms: number | null; status: number | null; error: string | null }, [string, number]>(
				// Cap on the newest points: take the latest 20 000, then return them oldest first.
				'SELECT at, location, ok, latency_ms, status, error FROM (SELECT at, location, ok, latency_ms, status, error FROM check_results WHERE rule_id = ? AND at >= ? ORDER BY at DESC LIMIT 20000) ORDER BY at',
			)
			.all(rule.id, since);
		const locations = (rule.spec.uptime?.locations ?? []).map((location) => {
			const last = this.ctx.sqlite
				.query<{ at: number; ok: number; status: number | null; error: string | null; latency_ms: number | null }, [string, string]>(
					'SELECT at, ok, status, error, latency_ms FROM check_results WHERE rule_id = ? AND location = ? ORDER BY at DESC LIMIT 1',
				)
				.get(rule.id, location);
			return {
				location,
				label: this.locationLabel(location, nodes),
				lastAt: last ? new Date(last.at).toISOString() : null,
				lastOk: last ? last.ok === 1 : null,
				lastStatus: last?.status ?? null,
				lastError: last?.error ?? null,
				lastLatencyMs: last?.latency_ms ?? null,
			};
		});
		const days = this.days(rule.id, 90, now);
		return {
			ruleId: rule.id,
			locations,
			points: points.map((point) => ({
				at: new Date(point.at).toISOString(),
				location: point.location,
				ok: point.ok === 1,
				latencyMs: point.latency_ms,
				status: point.status,
				error: point.error,
			})),
			days,
			uptime: {
				day: this.#ratio(rule.id, now - DAY_MS),
				week: this.#ratio(rule.id, now - 7 * DAY_MS),
				month: this.#dailyRatio(days.slice(-30)),
				quarter: this.#dailyRatio(days),
			},
		};
	}

	/** Retention: raw results 14 days, rollups 400 days, and rows of deleted rules. */
	prune(now: number): void {
		this.ctx.sqlite.run('DELETE FROM check_results WHERE at < ?', [now - uptimeLimits.rawRetentionDays * DAY_MS]);
		this.ctx.sqlite.run('DELETE FROM check_daily WHERE day < ?', [dayOf(now - uptimeLimits.dailyRetentionDays * DAY_MS)]);
		this.ctx.sqlite.run('DELETE FROM check_results WHERE rule_id NOT IN (SELECT id FROM alert_rules)');
		this.ctx.sqlite.run('DELETE FROM check_daily WHERE rule_id NOT IN (SELECT id FROM alert_rules)');
	}
}
