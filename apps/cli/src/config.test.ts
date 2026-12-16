import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	TOKEN_ENV,
	URL_ENV,
	configDirectory,
	configFile,
	normalizePlatformUrl,
	readStoredConfig,
	resolveConfig,
	saveConfig,
} from './config.ts';

let dir = '';

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-config-'));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

const env = () =>
	({
		HOME: dir,
		YOAL_CONFIG_DIR: dir,
		YOAL_URL: undefined,
		YOAL_TOKEN: undefined,
		YOAL_CONTENT_DOMAIN: undefined,
	}) as Record<string, string | undefined>;

describe('config storage', () => {
	test('writes config.json with mode 0600 and reads it back', async () => {
		const values = env();
		const path = await saveConfig(
			{ url: 'https://control.example.com', token: 'sk_test_123', contentDomain: 'sites.example.com' },
			values,
		);

		expect(path).toBe(join(dir, 'config.json'));
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect((await stat(configDirectory(values))).mode & 0o777).toBe(0o700);

		const stored = await readStoredConfig(values);
		expect(stored?.url).toBe('https://control.example.com');
		expect(stored?.token).toBe('sk_test_123');
		expect(stored?.contentDomain).toBe('sites.example.com');
		expect(typeof stored?.savedAt).toBe('string');

		const text = await readFile(configFile(values), 'utf8');
		expect(text).toContain('"token": "sk_test_123"');
	});
});

describe('config resolution', () => {
	test('environment variables override stored credentials', async () => {
		const values = env();
		await saveConfig({ url: 'https://config.example.com', token: 'config-token' }, values);
		values[URL_ENV] = 'http://localhost:5173';
		values[TOKEN_ENV] = 'env-token';

		const resolved = await resolveConfig({}, values);
		expect(resolved.url).toBe('http://localhost:5173');
		expect(resolved.token).toBe('env-token');
		expect(resolved.origin).toBe('http://localhost:5173');
		expect(resolved.source).toEqual({
			url: 'env',
			token: 'env',
			contentDomain: 'unset',
		});
	});
});

describe('normalizePlatformUrl', () => {
	test('rejects non-http protocols', () => {
		expect(() => normalizePlatformUrl('ftp://example.com')).toThrow('http or https');
	});

	test('defaults bracketed IPv6 loopback and localhost to http', () => {
		expect(normalizePlatformUrl('[::1]:3000')).toBe('http://[::1]:3000');
		expect(normalizePlatformUrl('localhost:3000')).toBe('http://localhost:3000');
		expect(normalizePlatformUrl('127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
		expect(normalizePlatformUrl('control.example.com')).toBe('https://control.example.com');
	});
});
