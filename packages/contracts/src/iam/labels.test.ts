import { describe, expect, test } from 'bun:test';
import { allPermissions, describeForbidden, roles } from '../permissions.ts';
import { permissionLabel, permissionLabels, requestScopeFor } from './labels.ts';
import { ForbiddenError, requirePermission, type Principal } from '../principal.ts';

describe('permission labels (D480)', () => {
	test('every permission has a plain, lower-case label', () => {
		for (const permission of allPermissions) {
			const label = permissionLabels[permission];
			expect(label.length).toBeGreaterThan(3);
			expect(label).not.toContain(':');
			expect(label[0]).toBe(label[0]!.toLowerCase());
		}
	});

	test('unknown and platform permissions still read sensibly', () => {
		expect(permissionLabel('platform:updates')).toBe('update Yoal');
		expect(permissionLabel('platform:new-thing')).toBe('administer the platform');
		expect(permissionLabel('nope:nope')).toBe('nope:nope');
	});

	test('granting roles are narrowest first and match the role table', () => {
		const details = describeForbidden({ permission: 'deployment:promote', role: 'viewer' });
		expect(details.grantedBy).toEqual(['deployer', 'admin', 'owner']);
		for (const role of details.grantedBy) expect(roles[role]).toContain('deployment:promote');
		expect(details.hint).toContain('Your role is viewer');
		expect(details.requestAccess?.roleId).toBe('deployer');
	});

	test('owner-only permissions suggest owner, and holding the role suggests nothing', () => {
		expect(describeForbidden({ permission: 'org:delete', role: 'admin' }).requestAccess?.roleId).toBe('owner');
		const restricted = describeForbidden({ permission: 'project:read', role: 'viewer', reason: 'restricted' });
		expect(restricted.requestAccess).toBeUndefined();
		expect(restricted.hint).toContain('key or token');
		expect(describeForbidden({ permission: 'secret:create', reason: 'guardrail' }).requestAccess).toBeUndefined();
	});

	test('step-up, session-only and platform refusals give the right next step', () => {
		expect(describeForbidden({ permission: 'database:credentials', reason: 'step-up' }).verifyAgain).toBe(true);
		const sessionOnly = describeForbidden({ permission: 'member:invite', reason: 'session-only' });
		expect(sessionOnly.sessionOnly).toBe(true);
		expect(sessionOnly.hint).toContain('dashboard');
		expect(describeForbidden({ permission: 'platform:read' }).hint).toContain('platform administrator');
		expect(describeForbidden({ permission: 'project:create', reason: 'you are not a member of the target organisation' }).hint)
			.toBe('You can’t create projects: you are not a member of the target organisation.');
	});

	test('a request targets the project a resource lives in', () => {
		expect(requestScopeFor({ type: 'project', id: 'p1' })).toEqual({ type: 'project', id: 'p1' });
		expect(requestScopeFor({ type: 'database', id: 'd1', projectId: 'p2' })).toEqual({ type: 'project', id: 'p2' });
		expect(requestScopeFor({ type: 'database', id: 'd1' })).toEqual({ type: 'org' });
		expect(requestScopeFor(undefined)).toEqual({ type: 'org' });
	});

	test('requirePermission carries the details on the contracts error', () => {
		const principal = { kind: 'user', userId: 'u', orgId: 'o', role: 'viewer', permissions: new Set() } as unknown as Principal;
		try {
			requirePermission(principal, 'project:create');
			throw new Error('expected a refusal');
		} catch (error) {
			expect(error).toBeInstanceOf(ForbiddenError);
			expect((error as ForbiddenError).details.label).toBe('create projects');
			expect((error as ForbiddenError).message).toStartWith('Missing permission project:create');
		}
	});
});
