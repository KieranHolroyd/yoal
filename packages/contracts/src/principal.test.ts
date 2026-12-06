import { describe, expect, test } from 'bun:test';
import {
	canAdministerPlatform,
	canViewPlatform,
	type Principal,
} from './principal.ts';
import type { Permission } from './permissions.ts';

function principal(overrides: Partial<Principal> = {}): Principal {
	return {
		kind: 'user',
		userId: 'usr_1',
		orgId: 'org_1',
		role: 'viewer',
		permissions: new Set<Permission>(['project:read']),
		...overrides,
	};
}

describe('principal v2', () => {
	test('new machine kinds never get platform access by accident', () => {
		for (const kind of ['serviceAccount', 'workload', 'job', 'node'] as const) {
			expect(canViewPlatform(principal({ kind }))).toBe(false);
			expect(canAdministerPlatform(principal({ kind }))).toBe(false);
		}
	});
});
