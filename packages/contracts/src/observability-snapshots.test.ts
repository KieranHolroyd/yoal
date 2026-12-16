import { describe, expect, test } from 'bun:test';
import {
	dashboardSnapshotCreateSchema,
	dashboardSnapshotPath,
	interpolateDashboardText,
	snapshotNames,
} from './observability-snapshots.ts';
import { worksWithoutTelemetry } from './observability-logs.ts';
import { dashboardTemplates } from './observability-templates.ts';
import type { QueryResult } from './observability.ts';

describe('dashboard snapshots (D433)', () => {
	test('create input defaults to every panel and a day', () => {
		const parsed = dashboardSnapshotCreateSchema.parse({ range: { from: 'a', to: 'b' } });
		expect(parsed.panelIds).toEqual([]);
		expect(parsed.expiresIn).toBe('24h');
		expect(() => dashboardSnapshotCreateSchema.parse({ range: { from: 'a', to: 'b' }, expiresIn: '1y' })).toThrow();
	});

	test('the share path encodes the token', () => {
		expect(dashboardSnapshotPath('abc_-1')).toBe('/share/dashboards/abc_-1');
	});

	test('text interpolation matches the dashboard page', () => {
		expect(interpolateDashboardText('Env $env / ${svc}', { env: 'prod', svc: ['a', 'b'] })).toBe('Env prod / a, b');
		expect(interpolateDashboardText('$all', { all: ['$__all', 'x'] })).toBe('All');
		expect(interpolateDashboardText('$missing', {})).toBe('$missing');
	});

	test('names keep only ids that appear in the frozen results', () => {
		const result = { rows: [['prj_1', 3]] } as unknown as QueryResult;
		const names = snapshotNames([{ result }, {}], {
			project: { prj_1: 'Web', prj_2: 'Secret' },
			database: { db_1: 'Main' },
			storage: {},
			broker: {},
		});
		expect(names).toEqual({ project: { prj_1: 'Web' }, database: {}, storage: {}, broker: {} });
	});
});

describe('SQLite datasets and templates (D432)', () => {
	test('app_errors and nodes work without the telemetry store; traffic does not', () => {
		const builder = (dataset: string) => ({ mode: 'builder', builder: { dataset } }) as never;
		expect(worksWithoutTelemetry(builder('app_errors'))).toBe(true);
		expect(worksWithoutTelemetry(builder('nodes'))).toBe(true);
		expect(worksWithoutTelemetry(builder('logs'))).toBe(true);
		expect(worksWithoutTelemetry(builder('traffic'))).toBe(false);
		expect(worksWithoutTelemetry(undefined)).toBe(false);
	});

	test('the new templates read only their own dataset', () => {
		for (const id of ['app_errors', 'nodes'] as const) {
			const panels = dashboardTemplates[id].panels;
			expect(panels.length).toBeGreaterThan(2);
			for (const panel of panels) if (panel.query?.mode === 'builder') expect(panel.query.builder.dataset).toBe(id);
		}
	});
});
