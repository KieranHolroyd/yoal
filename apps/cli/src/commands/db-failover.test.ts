import { describe, expect, test } from 'bun:test';
import { drillCommitSummary } from './db-failover.ts';

/** `yoal db failover` shows what a drill's commit probe measured (D306), never an assumed 0. */
describe('drill commit summary', () => {
	test('acknowledged against counted once measured', () => {
		expect(
			drillCommitSummary({ status: 'passed', lostCommits: 0, evidence: { phase: 'done', acknowledgedCommits: 20, countedCommits: 20 } }),
		).toBe('20 acknowledged, 20 counted, 0 lost');
		expect(
			drillCommitSummary({ status: 'failed', lostCommits: 2, evidence: { phase: 'done', acknowledgedCommits: 20, countedCommits: 18 } }),
		).toBe('20 acknowledged, 18 counted, 2 lost');
	});

	test('the phase while it runs, and unmeasured when the count never came', () => {
		expect(drillCommitSummary({ status: 'running', lostCommits: null, evidence: { phase: 'probing' } })).toBe('probing the primary…');
		expect(drillCommitSummary({ status: 'running', lostCommits: null, evidence: { phase: 'counting', acknowledgedCommits: 20 } })).toContain(
			'counting on the new primary',
		);
		expect(drillCommitSummary({ status: 'passed', lostCommits: null, evidence: { phase: 'done', acknowledgedCommits: 20, countedCommits: null } })).toBe(
			'20 acknowledged, not counted (unmeasured)',
		);
		expect(drillCommitSummary({ status: 'failed', lostCommits: null, evidence: { probe: { skipped: 'old agent' } } })).toContain('not measured');
	});
});
