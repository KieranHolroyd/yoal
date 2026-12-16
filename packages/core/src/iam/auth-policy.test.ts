import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { roles } from '@yoal/contracts';
import {
	applyApiKeyDailyLimit,
	capMcpScopes,
	cliKeyExpiresInSeconds,
	cliKeyScopes,
	defaultAuthPolicy,
	mcpGrantRefused,
	normalizeAuthPolicy,
} from './auth-policy.ts';

describe('token policy (D485–D487)', () => {
	test('defaults: deployer-scoped CLI keys for 90 days, 100k requests a day, MCP allowed', () => {
		const policy = defaultAuthPolicy('org_1');
		expect(cliKeyScopes(policy)).toEqual([...roles.deployer]);
		expect(cliKeyExpiresInSeconds(policy)).toBe(90 * 86_400);
		expect(policy.apiKeyDailyLimit).toBe(100_000);
		expect(policy.mcpGrants).toBe('allow');
	});

	test('the full-role and no-expiry choices are explicit', () => {
		const policy = normalizeAuthPolicy('org_1', { cliKeyScope: 'role', cliKeyTtlDays: 0 });
		expect(cliKeyScopes(policy)).toBeUndefined();
		expect(cliKeyExpiresInSeconds(policy)).toBeUndefined();
	});

	test('limits are validated', () => {
		expect(() => normalizeAuthPolicy('org_1', { cliKeyTtlDays: 400 })).toThrow();
		expect(() => normalizeAuthPolicy('org_1', { apiKeyDailyLimit: 5 })).toThrow();
		expect(() => normalizeAuthPolicy('org_1', { mcpGrants: 'maybe' as never })).toThrow();
	});

	test('read-only keeps read scopes and identity scopes', () => {
		const policy = normalizeAuthPolicy('org_1', { mcpGrants: 'read-only' });
		expect(capMcpScopes(policy, ['openid', 'project:read', 'deployment:create', 'logs:query'])).toEqual([
			'openid',
			'project:read',
			'logs:query',
		]);
		expect(capMcpScopes(defaultAuthPolicy('o'), ['deployment:create'])).toEqual(['deployment:create']);
	});

	test('block refuses grants made after it, keeps older ones', () => {
		const blocked = { mcpGrants: 'block' as const, mcpGrantsChangedAt: 1_000 };
		expect(mcpGrantRefused(blocked, 500)).toBe(false);
		expect(mcpGrantRefused(blocked, 1_500)).toBe(true);
		expect(mcpGrantRefused(blocked, null)).toBe(true);
		expect(mcpGrantRefused({ mcpGrants: 'allow', mcpGrantsChangedAt: null }, 1_500)).toBe(false);
	});

	test('the daily limit is stamped on a key and on every key of an org', () => {
		const db = new Database(':memory:');
		db.run('CREATE TABLE apikey (id TEXT, metadata TEXT, rateLimitEnabled INTEGER, rateLimitMax INTEGER, rateLimitTimeWindow INTEGER)');
		db.run(`INSERT INTO apikey VALUES ('k1', '{"orgId":"org_1"}', 1, 10, 0), ('k2', '"{\\"orgId\\":\\"org_1\\"}"', 1, 10, 0), ('k3', '{"orgId":"org_2"}', 1, 10, 0)`);
		expect(applyApiKeyDailyLimit(db, { orgId: 'org_1' }, 500)).toBe(2);
		expect(applyApiKeyDailyLimit(db, { keyId: 'k3' }, 700)).toBe(1);
		const rows = db.query<{ id: string; rateLimitMax: number }, []>('SELECT id, rateLimitMax FROM apikey ORDER BY id').all();
		expect(rows).toEqual([
			{ id: 'k1', rateLimitMax: 500 },
			{ id: 'k2', rateLimitMax: 500 },
			{ id: 'k3', rateLimitMax: 700 },
		]);
		expect(applyApiKeyDailyLimit(new Database(':memory:'), { orgId: 'org_1' }, 1)).toBe(0);
	});
});
