import { describe, expect, test } from 'bun:test';
import { certificateFleetFingerprint } from '@yoal/contracts';
import { ingressHealth, loadedCertificateFingerprint } from './ingress-health.ts';

const pairs = [
	{ host: 'app.example.com', fingerprint: 'a'.repeat(64) },
	{ host: '*.apps.example.com', fingerprint: 'b'.repeat(64) },
];
const fleet = certificateFleetFingerprint(pairs);

function health(loaded: string | null) {
	return ingressHealth({
		draining: false,
		caddyOk: true,
		desiredStateVersion: 3,
		appliedStateVersion: 3,
		lastConvergedAt: 0,
		now: 1,
		expectedCertificateFingerprint: fleet,
		loadedCertificateFingerprint: loaded,
	});
}

describe('shared-certificate health (HA-PLAN H19/H20)', () => {
	test('a node serving one of its delivered pairs reports the fleet fingerprint and is ready', () => {
		const leaf = 'BB:'.repeat(31) + 'BB';
		const loaded = loadedCertificateFingerprint(leaf, { fleet, fingerprints: pairs.map((pair) => pair.fingerprint) });
		expect(loaded).toBe(fleet);
		expect(health(loaded).status).toBe('ok');
	});

	test('a node serving a certificate it was not delivered is unready', () => {
		const loaded = loadedCertificateFingerprint('c'.repeat(64), { fleet, fingerprints: pairs.map((pair) => pair.fingerprint) });
		expect(loaded).toBe('c'.repeat(64));
		expect(health(loaded)).toMatchObject({ status: 'unready', reason: 'certificates' });
	});

	test('without delivered certificates the leaf is reported as before', () => {
		expect(loadedCertificateFingerprint('AA:BB', { fleet: null, fingerprints: [] })).toBe('aabb');
	});
});
