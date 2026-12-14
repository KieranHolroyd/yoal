import { DRILL_PROBE_TABLE, type DatabaseDrillProbeResult, type WorkloadActivation } from '@yoal/contracts';
import { bunCallConnector, ownerCredentials, rowsOf, type CallClient, type CallConnector } from './database-call.ts';

/**
 * `database.drillProbe` (H43, D306): the acknowledged-commit probe of a failover drill.
 *
 * The control plane sends it only to the disposable drill database's primary (and, after the
 * promotion, to the new primary). Every statement here is fixed text; the drill id and sequence
 * numbers are bound as parameters.
 *
 * - `write` creates `yoal_drill_commits` if absent, then inserts rows 1..N, each its own autocommit
 *   statement. A row counts as acknowledged only when the server confirmed its commit to this
 *   client. The series stops at the first error or at the deadline; whatever was confirmed by then
 *   is reported, the rest is not.
 * - `count` counts this drill's rows up to `throughSeq`.
 */

export interface DrillProbeTaskInput {
	engine: 'postgres';
	action: 'write' | 'count';
	drillId: string;
	rows: number;
	throughSeq: number;
	timeoutSeconds: number;
}

export interface DrillProbeOptions {
	port: number;
	activation: WorkloadActivation;
	connect?: CallConnector;
	signal?: AbortSignal;
}

export const DRILL_PROBE_SQL = {
	create: `CREATE TABLE IF NOT EXISTS ${DRILL_PROBE_TABLE} (drill_id text NOT NULL, seq integer NOT NULL, written_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (drill_id, seq))`,
	insert: `INSERT INTO ${DRILL_PROBE_TABLE} (drill_id, seq) VALUES ($1, $2)`,
	count: `SELECT count(*)::int AS n FROM ${DRILL_PROBE_TABLE} WHERE drill_id = $1 AND seq <= $2`,
} as const;

const DRILL_ID = /^drl_[A-Za-z0-9_-]{1,80}$/;

export async function runDrillProbe(input: DrillProbeTaskInput, options: DrillProbeOptions): Promise<DatabaseDrillProbeResult> {
	if (input.engine !== 'postgres') throw new Error('Failover drill probes are PostgreSQL only.');
	if (!DRILL_ID.test(input.drillId)) throw new Error('The drill id is not a drill id.');
	const credentials = ownerCredentials('postgres', options.activation);
	const client = (options.connect ?? bunCallConnector())({ adapter: 'postgres', hostname: '127.0.0.1', port: options.port, ...credentials });
	const started = performance.now();
	const deadline = Date.now() + input.timeoutSeconds * 1000;
	const result = (partial: Partial<DatabaseDrillProbeResult>): DatabaseDrillProbeResult => ({
		action: input.action,
		attempted: 0,
		acknowledged: 0,
		highestAcknowledgedSeq: null,
		counted: null,
		error: null,
		...partial,
		durationMs: Math.round((performance.now() - started) * 10) / 10,
	});
	try {
		if (input.action === 'count') {
			const rows = rowsOf(await bounded(client, [{ text: DRILL_PROBE_SQL.count, params: [input.drillId, input.throughSeq] }], deadline, options.signal));
			const counted = Number(rows[0]?.n);
			if (!Number.isInteger(counted) || counted < 0) throw new Error('The count returned no number.');
			return result({ counted });
		}
		await bounded(client, [{ text: DRILL_PROBE_SQL.create, params: [] }], deadline, options.signal);
		let attempted = 0;
		let acknowledged = 0;
		let highest: number | null = null;
		for (let seq = 1; seq <= input.rows; seq += 1) {
			attempted += 1;
			try {
				await bounded(client, [{ text: DRILL_PROBE_SQL.insert, params: [input.drillId, seq] }], deadline, options.signal);
			} catch (error) {
				// Not acknowledged: the commit may or may not exist; the count after the promotion only
				// counts rows up to the highest acknowledged one.
				return result({ attempted, acknowledged, highestAcknowledgedSeq: highest, error: errorText(error).slice(0, 2000) });
			}
			acknowledged += 1;
			highest = seq;
		}
		return result({ attempted, acknowledged, highestAcknowledgedSeq: highest });
	} finally {
		await client.close().catch(() => undefined);
	}
}

/** One autocommit round trip, abandoned (and the connection closed by the caller) at the deadline. */
async function bounded(client: CallClient, statements: Parameters<CallClient['run']>[0], deadline: number, signal?: AbortSignal): Promise<unknown> {
	const remaining = deadline - Date.now();
	if (remaining <= 0) throw new Error('The probe ran out of time.');
	let timer: ReturnType<typeof setTimeout> | undefined;
	let onAbort: (() => void) | undefined;
	const stop = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error('The probe ran out of time.')), remaining);
		if (signal) {
			onAbort = () => reject(new Error('The probe was stopped because the agent is shutting down.'));
			if (signal.aborted) onAbort();
			else signal.addEventListener('abort', onAbort, { once: true });
		}
	});
	try {
		return await Promise.race([client.run(statements, { transaction: false }), stop]);
	} finally {
		clearTimeout(timer);
		if (onAbort) signal?.removeEventListener('abort', onAbort);
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
