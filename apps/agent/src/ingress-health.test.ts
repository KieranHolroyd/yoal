import { describe, expect, test } from 'bun:test';
import { certificateFleetFingerprint } from '@yoal/contracts';
import { certificateProbeName, ingressHealth, loadedCertificateFingerprint } from './ingress-health.ts';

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

describe('certificateProbeName', () => {
	test('probes the content domain when the delivered set covers it', () => {
		expect(certificateProbeName('sites.test', ['*.sites.test', 'sites.test', 'control.test'])).toBe('sites.test');
		expect(certificateProbeName('a.sites.test', ['*.sites.test'])).toBe('a.sites.test');
	});

	test('after a domain change with no certificate for the new name yet, probes a delivered host instead', () => {
		// The fleet still holds the old domain's pairs; every node would otherwise fail `certificates`.
		const delivered = ['*.old.test', 'control.test', 'old.test'];
		expect(certificateProbeName('new.test', delivered)).toBe('control.test');
		expect(certificateProbeName('new.test', ['*.old.test'])).toBe('yoal-health.old.test');
		// A wildcard covers one label only.
		expect(certificateProbeName('a.b.old.test', ['*.old.test'])).toBe('yoal-health.old.test');
	});

	test('with nothing delivered (per-node issuance) the content domain is kept', () => {
		expect(certificateProbeName('sites.test', [])).toBe('sites.test');
		expect(certificateProbeName(null, [])).toBeNull();
	});
});
