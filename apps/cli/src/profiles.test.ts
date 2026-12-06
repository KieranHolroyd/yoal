import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
	DEFAULT_PROFILE,
	PROFILE_ENV,
	addProfile,
	clearCredentials,
	configDirectory,
	configFile,
	describeConfig,
	describeProfiles,
	listProfileNames,
	readProfile,
	resolveConfig,
	saveConfig,
	setProfileOverride,
	setStoredConfigValue,
} from './config.ts';

let dir = '';

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), 'yoal-cli-profiles-'));
	setProfileOverride(undefined);
});

afterEach(async () => {
	setProfileOverride(undefined);
	await rm(dir, { recursive: true, force: true });
});

const env = () =>
	({
		HOME: dir,
		YOAL_CONFIG_DIR: dir,
		YOAL_URL: undefined,
		YOAL_TOKEN: undefined,
		YOAL_CONTENT_DOMAIN: undefined,
		YOAL_PROFILE: undefined,
	}) as Record<string, string | undefined>;

describe('profiles', () => {
	test('reads a legacy single-profile config as the default profile', async () => {
		const values = env();
		await Bun.write(
			configFile(values),
			JSON.stringify({
				version: 1,
				url: 'https://control.example.com',
				token: 'legacy-token',
				contentDomain: 'sites.example.com',
			}),
		);

		expect(await listProfileNames(values)).toEqual([DEFAULT_PROFILE]);
		const report = await describeProfiles(values);
		expect(report.activeProfile).toBe(DEFAULT_PROFILE);
		expect(report.currentProfile).toBe(DEFAULT_PROFILE);

		const resolved = await resolveConfig({}, values);
		expect(resolved.profile).toBe(DEFAULT_PROFILE);
		expect(resolved.url).toBe('https://control.example.com');
		expect(resolved.token).toBe('legacy-token');
	});

	test('writes version 2 profiles with 0600 permissions', async () => {
		const values = env();
		await saveConfig(
			{ url: 'https://prod.example.com', token: 'prod-token', contentDomain: 'prod.example.com' },
			values,
		);

		const path = configFile(values);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect((await stat(configDirectory(values))).mode & 0o777).toBe(0o700);

		const raw = JSON.parse(await readFile(path, 'utf8')) as {
			version: number;
			activeProfile: string;
			profiles: Record<string, { url?: string; token?: string }>;
		};
		expect(raw.version).toBe(2);
		expect(raw.activeProfile).toBe(DEFAULT_PROFILE);
		expect(raw.profiles[DEFAULT_PROFILE]).toMatchObject({
			url: 'https://prod.example.com',
			token: 'prod-token',
		});
	});

	test('refuses to guess when several profiles exist and none is active', async () => {
		const values = env();
		await Bun.write(
			configFile(values),
			JSON.stringify({
				version: 2,
				profiles: {
					prod: { url: 'https://prod.example.com', token: 'prod-token' },
					staging: { url: 'https://staging.example.com', token: 'staging-token' },
				},
			}),
		);

		await expect(resolveConfig({}, values)).rejects.toThrow('none is active');
		await expect(describeConfig(values)).rejects.toThrow('none is active');
		expect((await describeProfiles(values)).currentProfile).toBeUndefined();

		// A per-command profile (or env) still works.
		expect((await resolveConfig({ profile: 'staging' }, values)).profile).toBe('staging');
		values[PROFILE_ENV] = 'prod';
		expect((await resolveConfig({}, values)).profile).toBe('prod');
	});

	test('keeps tokens and settings isolated per profile', async () => {
		const values = env();
		await addProfile(
			'prod',
			{ url: 'https://prod.example.com', token: 'prod-token', contentDomain: 'prod.example.com' },
			{},
			values,
		);
		await addProfile(
			'staging',
			{
				url: 'https://staging.example.com',
				token: 'staging-token',
				contentDomain: 'staging.example.com',
			},
			{},
			values,
		);

		await clearCredentials(values, 'staging');
		const staging = await readProfile('staging', values);
		expect(staging).toMatchObject({
			url: 'https://staging.example.com',
			contentDomain: 'staging.example.com',
		});
		expect(staging?.token).toBeUndefined();
		expect(await readProfile('prod', values)).toMatchObject({
			url: 'https://prod.example.com',
			token: 'prod-token',
			contentDomain: 'prod.example.com',
		});

		setProfileOverride('staging');
		await setStoredConfigValue('url', 'http://localhost:3000', values);
		expect((await readProfile('staging', values))?.url).toBe('http://localhost:3000');
		expect((await readProfile('prod', values))?.url).toBe('https://prod.example.com');
	});
});
