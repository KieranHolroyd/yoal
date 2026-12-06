import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	readCachedToken,
	tokenCachePath,
	writeCachedToken,
} from './kubernetes.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-k8s-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('token cache', () => {
	const now = Date.parse('2026-11-18T12:00:00Z');
	const token = (expiresInMs: number) => ({
		token: 'tok',
		expiresAt: new Date(now + expiresInMs).toISOString(),
		audience: 'k8s:kc_1',
		groups: ['yoal:viewers'],
	});

	test('writes the cache with mode 0600 and reads it back', async () => {
		const path = tokenCachePath(dir, { url: 'https://a', credential: 'key', cluster: 'lab', profile: 'p' });
		await writeCachedToken(path, token(10 * 60_000));
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700);
		expect((await readCachedToken(path, now))?.token).toBe('tok');
		expect(await readCachedToken(path, now + 10 * 60_000)).toBeNull();
		expect(await readCachedToken(join(dir, 'missing.json'), now)).toBeNull();
	});
});
