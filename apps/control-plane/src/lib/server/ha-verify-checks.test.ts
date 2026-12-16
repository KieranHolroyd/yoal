import { describe, expect, test } from 'bun:test';
import { inverseFlagChange, selfUpdateProbe } from './ha-verify-checks.ts';

describe('HA post-apply checks, control-plane half (D451)', () => {
	test('the revert puts each changed yoal.env key back as the running process read it', () => {
		expect(
			inverseFlagChange(
				{ set: { YOAL_FEATURE_CONTROL_STANDBY: '1', YOAL_FEATURE_DB_FAILOVER: '1' }, unset: ['YOAL_FEATURE_OLD'] },
				{ YOAL_FEATURE_DB_FAILOVER: '0', YOAL_FEATURE_OLD: '1' }
			)
		).toEqual({ set: { YOAL_FEATURE_DB_FAILOVER: '0', YOAL_FEATURE_OLD: '1' }, unset: ['YOAL_FEATURE_CONTROL_STANDBY'] });
	});

	test('the updater check: skipped on a dev server, failed without its trigger or with a dead run', () => {
		expect(selfUpdateProbe('unmanaged', null).status).toBe('skip');
		expect(selfUpdateProbe('not-enabled', null)).toMatchObject({ status: 'fail', detail: expect.stringContaining('yoal-update-self.path') });
		const dead = {
			running: true,
			stale: true,
			trigger: 'dashboard' as const,
			phase: 'building' as const,
			message: '',
			fromVersion: null,
			toVersion: null,
			startedAt: '2026-12-15T00:00:00Z',
			updatedAt: '2026-12-15T00:00:00Z'
		};
		expect(selfUpdateProbe('ready', dead).status).toBe('fail');
		expect(selfUpdateProbe('ready', null).status).toBe('pass');
	});
});
