import { describe, expect, test } from 'bun:test';
import { FEATURE_FLAGS } from '../../../../packages/contracts/src/features.ts';
import {
	checkerVerdict,
	featureGate,
	optInFlagState,
	spreadRefusalVerdict,
} from './judge.ts';
import type { CheckerSummary } from './report.ts';

const summary = (overrides: Partial<CheckerSummary> = {}): CheckerSummary => ({
	requests: 100,
	failedRequests: 0,
	failedByStatus: {},
	longestWriteGapMs: 100,
	acknowledgedWrites: 50,
	lostAcknowledgedWrites: 0,
	duplicateSingletonRuns: 0,
	invariants: { I4: 'pass', I6: 'pass' },
	failedInvariants: [],
	notObservedInvariants: [],
	...overrides,
});

describe('item 1: scenarios that need a flag skip only when it is off', () => {
	test('a refused spread is a skip only with the flag off; with it on it is a failure', () => {
		const off = spreadRefusalVerdict('container', featureGate({ ENDPOINTS_GATEWAY: false, SERVICE_ENDPOINTS: true }, ['SERVICE_ENDPOINTS', 'ENDPOINTS_GATEWAY']), 'nope');
		expect(off.verdict).toBe('skip');
		expect(off.reason).toContain('lab.ts up --feature ENDPOINTS_GATEWAY=1');
		expect(off.reason).not.toContain('databases.ts:3636');
		const on = spreadRefusalVerdict('container', { on: true, off: [] }, 'nope');
		expect(on.verdict).toBe('fail');
		expect(on.reason).toContain('nope');
	});
});

describe('item 4: single-node-gate checks every opt-in flag', () => {
	test('every flag whose default is false, from the registry', () => {
		const state = optInFlagState({}, null);
		const optIn = Object.values(FEATURE_FLAGS).filter((flag) => !flag.default).map((flag) => flag.name);
		expect(Object.keys(state).sort()).toEqual([...optIn].sort());
		expect(optIn).toContain('ENDPOINTS_GATEWAY');
		expect(optIn).toContain('EXTERNAL_PROBER');
		expect(Object.values(state).every((value) => value === 'off')).toBe(true);
	});
});

describe('items 5 and 6: checker and failed requests', () => {
	test('I6 not observed is a failure, whatever else passed (7af9fe6f)', () => {
		expect(checkerVerdict(summary(), 0)).toMatchObject({ verdict: 'pass' });
		expect(checkerVerdict(summary({ invariants: { I6: 'not-observed' } }), 0)).toMatchObject({ verdict: 'fail', reason: expect.stringContaining('I6 was not-observed') });
		expect(checkerVerdict(summary({ invariants: {} }), 0)).toMatchObject({ verdict: 'fail', reason: expect.stringContaining('I6 was missing') });
		expect(checkerVerdict(summary({ failedInvariants: ['I4'], invariants: { I4: 'fail', I6: 'pass' } }), 1)).toMatchObject({ verdict: 'fail', reason: expect.stringContaining('I4') });
		expect(checkerVerdict(null, 2)).toMatchObject({ verdict: 'error' });
		expect(checkerVerdict(summary({ acknowledgedWrites: 0 }), 0, { requireWrites: true })).toMatchObject({ verdict: 'fail', reason: expect.stringContaining('no write was acknowledged') });
	});
});
