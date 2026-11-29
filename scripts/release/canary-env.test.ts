import { describe, expect, test } from 'bun:test';
import { parseFeatureFlags } from '../../packages/contracts/src/index.ts';
import { canaryEnvironment } from './canary.ts';

describe('canaryEnvironment', () => {
	test('a canary never runs control-plane HA, even when the live install does', () => {
		// The copy gets the local store, and CONTROL_STANDBY without an arbiter answers 503 to
		// every request: prod's 0.17.3 test boot failed this way (2026-11-29).
		const env = canaryEnvironment(
			new Map([
				['YOAL_FEATURE_CONTROL_STANDBY', '1'],
				['YOAL_OBJECT_STORE', 'r2'],
				['R2_BUCKET', 'yoal-backups'],
			]),
			{ scratch: '/var/lib/yoal/update-canary/r1', unit: 'yoal-update-canary-1' },
		);
		expect(env.get('YOAL_OBJECT_STORE')).toBe('local');
		expect(env.has('R2_BUCKET')).toBe(false);
		expect(parseFeatureFlags(Object.fromEntries(env)).CONTROL_STANDBY).toBe(false);
		expect(env.get('YOAL_STANDBY')).toBe('1');
	});
});
