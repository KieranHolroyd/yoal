import { describe, expect, test } from 'bun:test';
import { daysAgo, verifiedLabel } from './verified.js';

const now = Date.parse('2026-12-15T12:00:00Z');
const verify = {
	intervalDays: 7,
	nextAt: null,
	runningSince: null,
	runningBackupId: null,
	lastAt: null,
	lastStatus: null,
	lastError: null
};

describe('verifiedLabel (D414)', () => {
	test('days ago and staleness', () => {
		expect(daysAgo('2026-12-15T01:00:00Z', now)).toBe('today');
		expect(daysAgo('2026-12-14T01:00:00Z', now)).toBe('1 day ago');
		const fresh = verifiedLabel({ enabled: true, lastVerifiedAt: '2026-12-12T12:00:00Z', verify }, now)!;
		expect(fresh).toMatchObject({ text: 'Verified 3 days ago', tone: 'success' });
		const stale = verifiedLabel({ enabled: true, lastVerifiedAt: '2026-11-25T12:00:00Z', verify }, now)!;
		expect(stale.tone).toBe('warning');
	});

	test('running, failed, never, and off', () => {
		expect(verifiedLabel({ enabled: true, lastVerifiedAt: null, verify: { ...verify, runningSince: '2026-12-15T11:00:00Z' } }, now)!.text).toBe('Verifying…');
		expect(verifiedLabel({ enabled: true, lastVerifiedAt: '2026-12-12T12:00:00Z', verify: { ...verify, lastStatus: 'failed', lastError: 'no tables' } }, now)).toMatchObject({ tone: 'danger', title: 'no tables' });
		expect(verifiedLabel({ enabled: true, lastVerifiedAt: null, verify }, now)!.text).toBe('Never verified');
		expect(verifiedLabel({ enabled: false, lastVerifiedAt: null, verify }, now)).toBeNull();
	});
});
