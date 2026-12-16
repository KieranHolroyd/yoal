import { describe, expect, test } from 'bun:test';
import type { KubernetesUpgradeCheck } from '@yoal/contracts';
import { upgradeCheckText } from './upgrade-check.js';

const check = (extra: Partial<KubernetesUpgradeCheck> = {}): KubernetesUpgradeCheck => ({
	from: '1.24',
	to: '1.25',
	checked: true,
	removedApis: [{ apiVersion: 'batch/v1beta1', kind: 'CronJob', replacement: 'batch/v1' }],
	offending: [],
	deprecatedInUse: [],
	notes: [],
	...extra
});

describe('upgrade dialog text (D471)', () => {
	test('names each offending object with its replacement', () => {
		const text = upgradeCheckText(
			check({
				offending: [
					{ apiVersion: 'batch/v1beta1', kind: 'CronJob', name: 'nightly', namespace: 'jobs', replacement: 'batch/v1', removedIn: '1.25' }
				]
			})
		);
		expect(text).toStartWith('1 object still uses APIs that 1.25 removes: CronJob jobs/nightly (batch/v1beta1 → batch/v1).');
	});

	test('says when nothing is affected, and passes notes through', () => {
		expect(upgradeCheckText(check())).toStartWith('No object uses an API that 1.25 removes.');
		expect(upgradeCheckText(check({ checked: false, notes: ['The cluster has a private API.'] }))).toStartWith('The cluster has a private API.');
	});

	test('a failed check falls back to the manual advice', () => {
		expect(upgradeCheckText(null)).toContain('check your manifests first');
	});
});
