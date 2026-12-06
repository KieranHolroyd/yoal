import { describe, expect, test } from 'bun:test';
import {
	memberChangeError,
} from './orgs.ts';


describe('memberChangeError', () => {
	test('only owners grant or change the owner role', () => {
		expect(memberChangeError('admin', { action: 'update-role', targetRole: 'viewer', role: 'owner', self: false }, 1)).toBeDefined();
		expect(memberChangeError('admin', { action: 'update-role', targetRole: 'owner', role: 'admin', self: false }, 2)).toBeDefined();
		expect(memberChangeError('admin', { action: 'update-role', targetRole: 'viewer', role: 'deployer', self: false }, 1)).toBeUndefined();
		expect(memberChangeError('owner', { action: 'update-role', targetRole: 'admin', role: 'owner', self: false }, 1)).toBeUndefined();
	});

	test('the last owner cannot be demoted or removed', () => {
		expect(memberChangeError('owner', { action: 'update-role', targetRole: 'owner', role: 'admin', self: true }, 1)).toContain('at least one owner');
		expect(memberChangeError('owner', { action: 'update-role', targetRole: 'owner', role: 'admin', self: true }, 2)).toBeUndefined();
		expect(memberChangeError('owner', { action: 'remove', targetRole: 'owner', self: false }, 1)).toContain('at least one owner');
		expect(memberChangeError('owner', { action: 'remove', targetRole: 'owner', self: false }, 2)).toBeUndefined();
	});
});
