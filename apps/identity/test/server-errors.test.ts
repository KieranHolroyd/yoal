import { describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import type { IdentityCore } from '@yoal/core/identity';
import { createIdentityHandler } from '../src/server.ts';

const LEAK = 'SQLITE_ERROR: no such table user_pools at /var/lib/yoal/identity/key-7f3a';

/** A core whose every engine and discovery call fails with an internal message. */
function failingCore(): IdentityCore {
	const boom = async (): Promise<never> => {
		throw new Error(LEAK);
	};
	return {
		userPoolEngine: { token: boom },
		userPools: { discovery: boom, jwks: boom },
	} as unknown as IdentityCore;
}

function handler(logged: string[]) {
	return createIdentityHandler({
		core: failingCore(),
		sqlite: new Database(':memory:'),
		secureCookies: false,
		log: (level, message) => logged.push(`${level} ${message}`),
	});
}

describe('identity server error responses', () => {
	test('token endpoint 500 hides the internal message and logs it server-side', async () => {
		const logged: string[] = [];
		const response = await handler(logged)(
			new Request('https://auth.example.test/pool1/oauth2/token', {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: 'grant_type=authorization_code&code=abc',
			}),
		);
		expect(response.status).toBe(500);
		const body = (await response.json()) as { error: string; error_description: string };
		expect(body.error).toBe('server_error');
		expect(body.error_description).toBe('Internal server error.');
		expect(JSON.stringify(body)).not.toContain('SQLITE');
		expect(logged.some((line) => line.includes(LEAK))).toBe(true);
	});

	test('discovery 500 uses a server_error body, not not_found', async () => {
		const response = await handler([])(new Request('https://auth.example.test/pool1/.well-known/openid-configuration'));
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: 'server_error' });
	});

	test('jwks 500 uses a server_error body, not not_found', async () => {
		const response = await handler([])(new Request('https://auth.example.test/pool1/.well-known/jwks.json'));
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ error: 'server_error' });
	});
});
