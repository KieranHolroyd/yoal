import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { isRoleReduction, revokeOrgSessions } from './member-sessions';

describe('member sessions (D484)', () => {
	test('only a lower role is a reduction', () => {
		expect(isRoleReduction('admin', 'viewer')).toBe(true);
		expect(isRoleReduction('owner', 'admin')).toBe(true);
		expect(isRoleReduction('viewer', 'deployer')).toBe(false);
		expect(isRoleReduction('deployer', 'deployer')).toBe(false);
		expect(isRoleReduction('admin', 'custom-role')).toBe(true);
	});

	test('revokes the user’s sessions in that organisation only', () => {
		const db = new Database(':memory:');
		db.run('CREATE TABLE session (id TEXT PRIMARY KEY, userId TEXT, activeOrganizationId TEXT)');
		db.run("INSERT INTO session VALUES ('s1', 'u1', 'o1'), ('s2', 'u1', 'o2'), ('s3', 'u2', 'o1'), ('s4', 'u1', 'o1')");
		expect(revokeOrgSessions(db, 'u1', 'o1')).toBe(2);
		expect(db.query<{ id: string }, []>('SELECT id FROM session ORDER BY id').all().map((row) => row.id)).toEqual(['s2', 's3']);
		expect(revokeOrgSessions(new Database(':memory:'), 'u1', 'o1')).toBe(0);
	});
});
