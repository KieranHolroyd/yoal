import { describe, expect, test } from 'bun:test';
import { StepUpFailureBudget } from './failures';

describe('StepUpFailureBudget', () => {
	test('counts across methods until the fifth failure exhausts the session', () => {
		const budget = new StepUpFailureBudget(5);
		for (let attempt = 1; attempt <= 4; attempt++)
			expect(budget.record('session')).toEqual({ count: attempt, exhausted: false });
		expect(budget.record('session')).toEqual({ count: 5, exhausted: true });
		expect(budget.exhausted('session')).toBe(true);
	});
});
