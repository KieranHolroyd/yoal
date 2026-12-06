import { describe, expect, test } from 'bun:test';
import { allPermissions, mcpConfirmedWrites, statements } from './catalog.ts';
import {
	permissionCatalog,
	stepUpPermissions,
} from '../permissions.ts';

describe('permission catalog', () => {
	test('every permission has one metadata entry and a description', () => {
		expect(Object.keys(permissionCatalog).sort()).toEqual([...allPermissions].sort());
		for (const permission of allPermissions) {
			const meta = permissionCatalog[permission];
			expect(meta.permission).toBe(permission);
			expect(String(meta.resource)).toBe(permission.split(':')[0]!);
			expect(meta.action).toBe(permission.split(':')[1]!);
			expect(meta.description.length).toBeGreaterThan(0);
		}
	});

	test('every permission can be granted somewhere', () => {
		for (const permission of allPermissions) {
			const { scopes } = permissionCatalog[permission];
			expect(scopes.length).toBeGreaterThan(0);
			expect(scopes.includes('org') || scopes.includes('platform')).toBe(true);
			expect(new Set(scopes).size).toBe(scopes.length);
		}
	});

	test('secret and admin permissions are never offered to MCP clients, except confirmed writes', () => {
		for (const permission of allPermissions) {
			const meta = permissionCatalog[permission];
			if (mcpConfirmedWrites.includes(permission)) continue;
			if (meta.risk === 'secret' || meta.risk === 'admin') expect(meta.mcp).toBe(false);
			if (meta.risk === 'admin') expect(meta.tokens).toBe('deny');
		}
	});

	test('risky permissions need step-up; reads and writes do not', () => {
		for (const permission of allPermissions) {
			const meta = permissionCatalog[permission];
			if (meta.risk === 'secret' || meta.risk === 'destructive' || meta.risk === 'admin')
				expect(meta.stepUp).not.toBe('none');
			if (meta.risk === 'read' || meta.risk === 'write') expect(meta.stepUp).toBe('none');
		}
		expect(permissionCatalog['org:transfer'].stepUp).toBe('always');
		expect(stepUpPermissions).toContain('org:transfer');
	});

	test('every statement resource has at least one action', () => {
		for (const actions of Object.values(statements)) expect(actions.length).toBeGreaterThan(0);
	});
});
