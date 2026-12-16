import { describe, expect, test } from 'bun:test';
import { SLUG_MAX, SLUG_PATTERN } from '@yoal/contracts';
import { workloadServiceAccountName } from './workload-identity.ts';

describe('workloadServiceAccountName', () => {
	test('keeps the plain wl-<project>-<env> name when it fits', () => {
		expect(workloadServiceAccountName('acme-api', 'production')).toBe('wl-acme-api-production');
	});

	test('long, similar project slugs in the same environment do not share a name', () => {
		const eu = workloadServiceAccountName('acme-payments-service-api-eu', 'production');
		const us = workloadServiceAccountName('acme-payments-service-api-us', 'production');
		expect(eu).not.toBe(us);
		for (const name of [eu, us]) {
			expect(name.length).toBeLessThanOrEqual(SLUG_MAX);
			expect(SLUG_PATTERN.test(name)).toBe(true);
		}
	});

	test('a truncated name is deterministic', () => {
		const slug = 'acme-payments-service-api-eu';
		expect(workloadServiceAccountName(slug, 'production')).toBe(
			workloadServiceAccountName(slug, 'production'),
		);
	});
});
