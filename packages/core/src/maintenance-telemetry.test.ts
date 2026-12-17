import { describe, expect, test } from 'bun:test';
import {
	planTelemetryMaintenance,
	TELEMETRY_FULL_ROLLUP_INTERVAL_MS,
	TELEMETRY_LATE_GRACE_MS,
	TELEMETRY_PRUNE_INTERVAL_MS,
	type TelemetryMaintenanceState,
} from './maintenance.ts';

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

describe('planTelemetryMaintenance (H3)', () => {
	const floor = (now: number) => Math.ceil((now - 48 * HOUR_MS) / HOUR_MS) * HOUR_MS;

	test('runs a full rollup and prune on boot, then skips mid-hour ticks', () => {
		const state: TelemetryMaintenanceState = {
			lastFullRollupAt: -Infinity,
			lastRolledHour: -Infinity,
			lastPruneAt: -Infinity,
		};
		const t0 = Date.UTC(2026, 11, 17, 10, 20, 0);
		const first = planTelemetryMaintenance(t0, floor(t0), state);
		expect(first.fullRollup).toBe(true);
		expect(first.rollupFromMs).toBeUndefined();
		expect(first.prune).toBe(true);
		state.lastFullRollupAt = t0;
		state.lastRolledHour = first.currentHourStart;
		state.lastPruneAt = t0;

		// One minute later (10:21): neither rollup nor prune runs.
		const t1 = t0 + MINUTE_MS;
		const second = planTelemetryMaintenance(t1, floor(t1), state);
		expect(second.fullRollup).toBe(false);
		expect(second.rollupFromMs).toBeNull();
		expect(second.prune).toBe(false);

		// 10 minutes later (10:30): prune runs, rollup still skipped.
		const t2 = t0 + TELEMETRY_PRUNE_INTERVAL_MS;
		const third = planTelemetryMaintenance(t2, floor(t2), state);
		expect(third.rollupFromMs).toBeNull();
		expect(third.prune).toBe(true);
	});

	test('rolls only the newly closed hour (+1h overlap) at hour boundaries and during the late grace window', () => {
		const t0 = Date.UTC(2026, 11, 17, 10, 59, 0);
		const hour10 = Date.UTC(2026, 11, 17, 10, 0, 0);
		const hour11 = Date.UTC(2026, 11, 17, 11, 0, 0);
		const state: TelemetryMaintenanceState = {
			lastFullRollupAt: t0,
			lastRolledHour: hour10,
			lastPruneAt: t0,
		};

		// 11:00 — hour 10 just closed.
		const atBoundary = planTelemetryMaintenance(hour11, floor(hour11), state);
		expect(atBoundary.fullRollup).toBe(false);
		expect(atBoundary.rollupFromMs).toBe(hour10 - HOUR_MS);
		state.lastRolledHour = atBoundary.currentHourStart;

		// 11:03 — inside the 5-minute grace window: re-roll only the just-closed hour (10:00..11:00).
		const inGrace = planTelemetryMaintenance(hour11 + 3 * MINUTE_MS, floor(hour11 + 3 * MINUTE_MS), state);
		expect(inGrace.fullRollup).toBe(false);
		expect(inGrace.rollupFromMs).toBe(hour10);

		// 11:06 — past grace window: skip rollup completely.
		const afterGrace = planTelemetryMaintenance(
			hour11 + TELEMETRY_LATE_GRACE_MS + MINUTE_MS,
			floor(hour11 + TELEMETRY_LATE_GRACE_MS + MINUTE_MS),
			state,
		);
		expect(afterGrace.rollupFromMs).toBeNull();
	});

	test('never rolls earlier than the complete-hour retention floor and runs a full rollup every 6h', () => {
		const t0 = Date.UTC(2026, 11, 17, 10, 0, 0);
		const state: TelemetryMaintenanceState = {
			lastFullRollupAt: t0,
			lastRolledHour: t0 - 100 * HOUR_MS, // stale cursor older than retention
			lastPruneAt: t0,
		};
		const t1 = t0 + HOUR_MS;
		const f = floor(t1);
		const plan = planTelemetryMaintenance(t1, f, state);
		expect(plan.rollupFromMs).toBe(f);

		const tFull = t0 + TELEMETRY_FULL_ROLLUP_INTERVAL_MS;
		const fullPlan = planTelemetryMaintenance(tFull, floor(tFull), state);
		expect(fullPlan.fullRollup).toBe(true);
		expect(fullPlan.rollupFromMs).toBeUndefined();
	});
});
