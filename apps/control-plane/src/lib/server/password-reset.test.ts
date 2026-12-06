import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { ResetThrottle, deleteResetTokens, hashRequestIp } from './password-reset';

const MINUTE = 60_000;

describe('ResetThrottle', () => {
	function throttle() {
		let now = 1_000_000;
		const limiter = new ResetThrottle({ perMinute: 1, perHour: 5, now: () => now });
		return { limiter, advance: (ms: number) => (now += ms) };
	}

	test('five an hour per address, then none until the oldest is an hour old', () => {
		const { limiter, advance } = throttle();
		for (let i = 0; i < 5; i++) {
			expect(limiter.take('ada@example.com')).toBe(true);
			advance(MINUTE);
		}
		expect(limiter.take('ada@example.com')).toBe(false);
		advance(55 * MINUTE - 1); // 59:59 after the first email
		expect(limiter.take('ada@example.com')).toBe(false);
		advance(1);
		expect(limiter.take('ada@example.com')).toBe(true);
	});
});

function authDb() {
	const sqlite = new Database(':memory:');
	sqlite.run(
		'CREATE TABLE verification (id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL, expiresAt TEXT)'
	);
	sqlite.run(
		'CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT NOT NULL, userId TEXT NOT NULL, role TEXT, createdAt TEXT)'
	);
	return sqlite;
}

describe('reset tokens', () => {
	test('deleteResetTokens voids every reset link of the user and nothing else', () => {
		const sqlite = authDb();
		const insert = sqlite.prepare(
			'INSERT INTO verification (id, identifier, value) VALUES (?, ?, ?)'
		);
		insert.run('1', 'reset-password:aaa', 'usr_1');
		insert.run('2', 'reset-password:bbb', 'usr_1');
		insert.run('3', 'reset-password:ccc', 'usr_2');
		insert.run('4', 'magic-link:ddd', 'usr_1');
		insert.run('5', 'reset-passwordx', 'usr_1');
		expect(deleteResetTokens(sqlite, 'usr_1')).toBe(2);
		const left = sqlite
			.query<{ id: string }, []>('SELECT id FROM verification ORDER BY id')
			.all()
			.map((row) => row.id);
		expect(left).toEqual(['3', '4', '5']);
	});
});

describe('hashRequestIp', () => {
	test('hashes the client address and never returns it raw', () => {
		const hash = hashRequestIp(
			new Request('https://x', { headers: { 'x-forwarded-for': '203.0.113.7, 10.0.0.1' } })
		);
		expect(hash).toMatch(/^[0-9a-f]{16}$/);
		expect(hash).toBe(
			hashRequestIp(new Request('https://x', { headers: { 'x-real-ip': '203.0.113.7' } }))
		);
		expect(hashRequestIp(new Request('https://x'))).toBeUndefined();
		expect(hashRequestIp(undefined)).toBeUndefined();
	});
});
