import { describe, expect, test } from 'bun:test';
import { haModeGate } from './ha-mode.ts';

/** HA mode's request gate (D519): which paths it refuses while the mode is off. */
describe('haModeGate', () => {
	test('lets everything through while HA mode is on', () => {
		expect(haModeGate('/api/v1/ha/status', true)).toBeNull();
		expect(haModeGate('/settings/high-availability', true)).toBeNull();
	});

	test.each([
		'/api/v1/ha',
		'/api/v1/ha/status',
		'/api/v1/ha/drills/abc/cancel',
		'/api/v1/cluster/certificates',
		'/api/v1/cluster/certificates/example.com/reissue',
		'/api/v1/databases/orders/failover',
		'/api/v1/databases/orders/switchover',
		'/api/v1/databases/orders/durability',
		'/api/v1/databases/orders/members',
		'/api/v1/projects/shop/ha-target'
	])('refuses %s while off', (path) => {
		expect(haModeGate(path, false)).toEqual({ kind: 'api' });
	});

	test('sends the High availability page to Clustering while off', () => {
		expect(haModeGate('/settings/high-availability', false)).toEqual({
			kind: 'page',
			location: '/settings/clustering?ha=off'
		});
		expect(haModeGate('/settings/high-availability/drills', false)?.kind).toBe('page');
	});

	test.each([
		'/api/v1/hardware',
		'/api/v1/hashes',
		'/api/v1/cluster',
		'/api/v1/databases/orders',
		'/api/v1/databases/orders/replicas',
		'/api/v1/databases/orders/replicas/r1/promote',
		'/api/v1/projects/ha-target',
		'/settings/clustering',
		'/settings/high-availability-old'
	])('leaves %s alone', (path) => {
		expect(haModeGate(path, false)).toBeNull();
	});
});
