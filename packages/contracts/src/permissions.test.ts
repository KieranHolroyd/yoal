import { describe, expect, test } from 'bun:test';
import {
	allPermissions,
	effectivePermissions,
	roles,
} from './permissions.ts';

describe('permissions', () => {
	test('every role only contains known permissions', () => {
		for (const perms of Object.values(roles))
			for (const p of perms) expect(allPermissions).toContain(p);
	});

	test('a viewer cannot be elevated by a broad token', () => {
		const eff = effectivePermissions(allPermissions, 'viewer');
		expect(eff.has('deployment:create')).toBe(false);
		expect(eff.has('deployment:read')).toBe(true);
	});
});
