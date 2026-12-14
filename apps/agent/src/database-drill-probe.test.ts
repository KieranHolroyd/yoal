import { describe, expect, test } from 'bun:test';
import type { WorkloadActivation } from '@yoal/contracts';
import type { CallConnector, CallStatement } from './database-call.ts';
import { DRILL_PROBE_SQL, runDrillProbe, type DrillProbeTaskInput } from './database-drill-probe.ts';

/** `database.drillProbe` on the node (H43, D306): acknowledged means the server confirmed it. */

const activation = { monitor: { ownerUser: 'owner', ownerPassword: 'secret', databaseName: 'drill' } } as unknown as WorkloadActivation;

const input = (overrides: Partial<DrillProbeTaskInput> = {}): DrillProbeTaskInput => ({
	engine: 'postgres',
	action: 'write',
	drillId: 'drl_abc123',
	rows: 5,
	throughSeq: 0,
	timeoutSeconds: 5,
	...overrides,
});

/** A connection that records statements; `respond` decides what each one does. */
function fake(respond: (statement: CallStatement) => Promise<unknown> | unknown) {
	const seen: Array<{ statement: CallStatement; transaction: boolean }> = [];
	let closed = false;
	const connect: CallConnector = () => ({
		async run(statements, { transaction }) {
			let last: unknown = [];
			for (const statement of statements) {
				seen.push({ statement, transaction });
				last = await respond(statement);
			}
			return last;
		},
		async close() {
			closed = true;
		},
	});
	return { connect, seen, closed: () => closed };
}

describe('drill probe writes', () => {
	test('creates the table, then one autocommit insert per row, all acknowledged', async () => {
		const conn = fake(() => []);
		const result = await runDrillProbe(input(), { port: 5432, activation, connect: conn.connect });
		expect(result).toMatchObject({ action: 'write', attempted: 5, acknowledged: 5, highestAcknowledgedSeq: 5, counted: null, error: null });
		expect(conn.seen[0]!.statement.text).toBe(DRILL_PROBE_SQL.create);
		const inserts = conn.seen.slice(1);
		expect(inserts.map((item) => item.statement.params)).toEqual([1, 2, 3, 4, 5].map((seq) => ['drl_abc123', seq]));
		// Each insert is its own commit, never one transaction for the series.
		expect(inserts.every((item) => item.transaction === false && item.statement.text === DRILL_PROBE_SQL.insert)).toBe(true);
		expect(conn.closed()).toBe(true);
	});

	test('stops at the first insert the server did not confirm', async () => {
		const conn = fake((statement) => {
			if (statement.params[1] === 3) throw new Error('canceling statement due to user request');
			return [];
		});
		const result = await runDrillProbe(input(), { port: 5432, activation, connect: conn.connect });
		expect(result).toMatchObject({ attempted: 3, acknowledged: 2, highestAcknowledgedSeq: 2, error: 'canceling statement due to user request' });
	});

	test('an insert still waiting at the deadline is not acknowledged', async () => {
		const conn = fake((statement) => (statement.params[1] === 2 ? new Promise(() => undefined) : []));
		const result = await runDrillProbe(input({ timeoutSeconds: 1 }), { port: 5432, activation, connect: conn.connect });
		expect(result).toMatchObject({ attempted: 2, acknowledged: 1, highestAcknowledgedSeq: 1 });
		expect(result.error).toContain('ran out of time');
		expect(conn.closed()).toBe(true);
	});

	test('refuses a drill id that is not one', async () => {
		const conn = fake(() => []);
		await expect(runDrillProbe(input({ drillId: "x'; drop table t; --" }), { port: 5432, activation, connect: conn.connect })).rejects.toThrow();
		expect(conn.seen).toHaveLength(0);
	});
});

describe('drill probe counts', () => {
	test('counts this drill up to the highest acknowledged seq', async () => {
		const conn = fake(() => [{ n: 18 }]);
		const result = await runDrillProbe(input({ action: 'count', throughSeq: 20 }), { port: 5432, activation, connect: conn.connect });
		expect(result).toMatchObject({ action: 'count', counted: 18, error: null });
		expect(conn.seen).toEqual([{ statement: { text: DRILL_PROBE_SQL.count, params: ['drl_abc123', 20] }, transaction: false }]);
	});

	test('a count that fails throws, so the task fails and the drill stays unmeasured', async () => {
		const conn = fake(() => {
			throw new Error('relation "yoal_drill_commits" does not exist');
		});
		await expect(runDrillProbe(input({ action: 'count', throughSeq: 20 }), { port: 5432, activation, connect: conn.connect })).rejects.toThrow(/does not exist/);
	});
});
