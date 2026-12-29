import { describe, expect, test } from 'bun:test';
import { cloudShellLimits } from '@yoal/contracts';
import { cloudShellEnv } from './cloud-shells.ts';

describe('cloudShellEnv (D236, D467)', () => {
	const startedAt = Date.UTC(2026, 11, 15, 9, 30, 0);

	test('a signed-in shell gets the key, the idle stop and the session end', () => {
		expect(
			cloudShellEnv({
				platformOrigin: 'https://control.example.com/',
				contentDomain: 'example.app',
				token: 'yoal_key',
				idleMinutes: 45,
				startedAt,
			}),
		).toEqual({
			YOAL_URL: 'https://control.example.com',
			YOAL_CONTENT_DOMAIN: 'example.app',
			YOAL_CLOUD_SHELL: '1',
			YOAL_ACCESS_URL: 'https://control.example.com/settings/access/requests',
			YOAL_SHELL_IDLE_STOP_MINUTES: '45',
			YOAL_SHELL_SESSION_ENDS_AT: String(Math.floor((startedAt + cloudShellLimits.maxSessionMs) / 1000)),
			YOAL_TOKEN: 'yoal_key',
		});
	});

	test('without a key there is no token, but still the access URL; the idle stop falls back to the default', () => {
		const env = cloudShellEnv({
			platformOrigin: 'https://control.example.com',
			contentDomain: 'example.app',
			token: null,
			idleMinutes: null,
			startedAt: null,
		});
		expect(env.YOAL_TOKEN).toBeUndefined();
		expect(env.YOAL_SHELL_SESSION_ENDS_AT).toBeUndefined();
		expect(env.YOAL_ACCESS_URL).toBe('https://control.example.com/settings/access/requests');
		expect(env.YOAL_SHELL_IDLE_STOP_MINUTES).toBe(String(cloudShellLimits.idleMs / 60_000));
	});
});
