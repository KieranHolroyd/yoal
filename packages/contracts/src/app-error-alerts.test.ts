import { describe, expect, test } from 'bun:test';
import { alertNeedsTelemetry, alertRuleInputSchema, alertRuleProblem, errorIssueAlertQuery, logAlertQuery } from './alerts.ts';
import { appErrorAssignSchema, appErrorListQuerySchema } from './app-errors.ts';
import { notificationTopicInfo } from './inbox.ts';

describe('error_issue_count rules (D435)', () => {
	test('the query is one series per issue, with optional filters', () => {
		const query = errorIssueAlertQuery('spike', { projectId: 'prj_1', environment: 'production' });
		expect(query.mode === 'builder' && query.builder.groupBy).toEqual(['project_id', 'issue_id']);
		expect(query.mode === 'builder' && query.builder.filters.map((filter) => filter.field)).toEqual(['project_id', 'environment']);
	});

	test('problems: wrong dataset, wrong measure, filter field, regression operator', () => {
		const condition = { op: 'gt' as const, threshold: 10 };
		expect(alertRuleProblem({ kind: 'error_issue_count', query: errorIssueAlertQuery('spike'), condition })).toBeNull();
		expect(alertRuleProblem({ kind: 'error_issue_count', query: logAlertQuery(), condition })?.message).toMatch(/app_errors/);
		expect(alertRuleProblem({ kind: 'error_issue_count', errorIssue: { mode: 'regression' }, query: errorIssueAlertQuery('spike'), condition })?.message).toMatch(
			/measures regressions/,
		);
		const filtered = errorIssueAlertQuery('spike');
		if (filtered.mode === 'builder') filtered.builder.filters.push({ field: 'issue_id', op: 'eq', value: 'x' });
		expect(alertRuleProblem({ kind: 'error_issue_count', query: filtered, condition })?.message).toMatch(/filter on/);
		expect(
			alertRuleProblem({ kind: 'error_issue_count', errorIssue: { mode: 'regression' }, query: errorIssueAlertQuery('regression'), condition: { op: 'lt', threshold: 1 } })
				?.path,
		).toBe('condition');
	});

	test('the input schema keeps the mode; rules that need ClickHouse are only telemetry metric rules', () => {
		const spec = alertRuleInputSchema.parse({
			name: 'x',
			kind: 'error_issue_count',
			errorIssue: {},
			query: errorIssueAlertQuery(),
			condition: { op: 'gt', threshold: 1 },
		});
		expect(spec.errorIssue).toEqual({ mode: 'spike' });
		expect(alertNeedsTelemetry(spec)).toBe(false);
		expect(alertNeedsTelemetry({ kind: 'log_count', query: logAlertQuery() })).toBe(false);
		expect(alertNeedsTelemetry({ kind: 'metric', query: errorIssueAlertQuery() })).toBe(false);
		expect(
			alertNeedsTelemetry({
				kind: 'metric',
				query: { mode: 'builder', builder: { dataset: 'traffic', metrics: [], groupBy: [], filters: [], timeSeries: false, interval: 'auto' } },
			}),
		).toBe(true);
		expect(alertNeedsTelemetry({ kind: 'metric', query: { mode: 'sql', sql: 'SELECT 1' } })).toBe(true);
	});
});

describe('assignee (D434)', () => {
	test('list filter and assign input', () => {
		expect(appErrorListQuerySchema.parse({ assigned: 'me' }).assigned).toBe('me');
		expect(() => appErrorListQuerySchema.parse({ assigned: 'someone' })).toThrow();
		expect(appErrorAssignSchema.parse({ assigneeId: null }).assigneeId).toBeNull();
		expect(notificationTopicInfo('error.assigned').id).toBe('error.assigned');
	});
});
