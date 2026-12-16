import { describe, expect, test } from 'bun:test';
import { savedQueryDashboardTime, savedQueryPanelDraft } from './log-saved-pin.ts';

const scopes = [{ kind: 'project' as const, id: 'prj_1' }];

describe('savedQueryPanelDraft', () => {
	test('a plain filter becomes a Logs panel over the same builder JSON as a log alert', () => {
		const built = savedQueryPanelDraft({ name: 'API errors', q: 'level:error service:api', scopes });
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.draft.viz).toBe('logs');
		expect(built.draft.title).toBe('API errors');
		expect(built.draft.query).toEqual({
			mode: 'builder',
			builder: {
				dataset: 'logs',
				metrics: [{ field: 'count', agg: 'count' }],
				groupBy: [],
				filters: [],
				timeSeries: false,
				interval: 'auto',
				logs: { q: 'level:error service:api', scopes },
			},
		});
	});

	test('a stats query becomes a chart', () => {
		const built = savedQueryPanelDraft({ name: 'Errors by minute', q: 'level:error | stats count() by bin(1m)', scopes }, 'Custom');
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.draft.viz).toBe('timeseries');
		expect(built.draft.title).toBe('Custom');
		expect(built.draft.query?.mode === 'builder' && built.draft.query.builder.logs).toEqual({ q: 'level:error', scopes });
	});

	test('patterns cannot be pinned', () => {
		expect(savedQueryPanelDraft({ name: 'p', q: 'timeout | patterns', scopes: [] }).ok).toBe(false);
		expect(savedQueryPanelDraft({ name: 'p', q: '(unclosed', scopes: [] }).ok).toBe(false);
	});

	test('dashboard time from the saved range', () => {
		expect(savedQueryDashboardTime({ range: { relative: '24h' } })).toEqual({ from: 'now-24h', to: 'now' });
		expect(savedQueryDashboardTime({ range: { from: 0, to: 1_000 } })).toEqual({ from: '1970-01-01T00:00:00.000Z', to: '1970-01-01T00:00:01.000Z' });
	});
});
