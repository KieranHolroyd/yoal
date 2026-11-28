import { describe, expect, test } from 'bun:test';
import {
	PLATFORM_CONFIG_SECTIONS,
	applyPlatformConfig,
	parsePlatformConfigRequest,
	platformManagedEnvKeys,
	validateGcsServiceAccount,
	validatePlatformConfigValue,
} from './platform-config.ts';
import { PLATFORM_SETTINGS, validateControlAddresses, validatePlatformSetting } from './platform-settings.ts';
import { NODE_SETTINGS, nodeManagedEnvKeys, validateNodeSetting } from './node-settings.ts';
import { SYSTEM_TOGGLE_KEYS, systemToggleValue } from './system-settings.ts';

const base = { id: 'cfg_0123456789abcdef', requestedAt: '2026-11-28T12:00:00.000Z', by: 'user_1' };

describe('platform settings (yoal.env values)', () => {
	test('every setting is in exactly one dashboard section, and validates its own example', () => {
		for (const spec of PLATFORM_SETTINGS) {
			expect(PLATFORM_CONFIG_SECTIONS[spec.section] as readonly string[]).toContain(spec.key);
			if (spec.placeholder && spec.input !== 'list' && spec.input !== 'number' && spec.key !== 'YOAL_ACME_CA')
				expect(validatePlatformSetting(spec.key, spec.placeholder)).toBeNull();
		}
		expect(new Set(PLATFORM_SETTINGS.map((spec) => spec.key)).size).toBe(PLATFORM_SETTINGS.length);
	});

	test('values are checked before they can reach yoal.env', () => {
		expect(validatePlatformConfigValue('YOAL_SSO_DEFAULT_ROLE', 'none')).toBeNull();
		expect(validatePlatformConfigValue('YOAL_SSO_DEFAULT_ROLE', 'owner')).toContain('must be one of');
		expect(validatePlatformConfigValue('GITLAB_ISSUER', 'http://gitlab.example.com')).toContain('https://');
		expect(validatePlatformConfigValue('YOAL_STORAGE_OBJECT_MAX_BYTES', '1024')).toContain('whole number');
		expect(validatePlatformConfigValue('YOAL_CLOUD_SHELL_IMAGE', 'ghcr.io/example/shell:1.2')).toBeNull();
		expect(validatePlatformConfigValue('YOAL_CLOUD_SHELL_IMAGE', 'not an image')).not.toBeNull();
		expect(validatePlatformConfigValue('YOAL_CLOUDFLARE_ZONE_ID', 'a'.repeat(32))).toBeNull();
		expect(validatePlatformConfigValue('YOAL_REPO', 'owner/name\nYOAL_X=1')).toContain('single line');
		expect(validatePlatformConfigValue('NOT_A_KEY', 'x')).toContain('not a setting');
	});

	test('control-plane addresses need nodeId=url, each node once', () => {
		expect(validateControlAddresses('node_a=https://10.0.0.2:3000, node_b=http://10.0.0.3:3000')).toBeNull();
		expect(validateControlAddresses('https://10.0.0.2')).toContain('nodeId=');
		expect(validateControlAddresses('a=https://x, a=https://y')).toContain('twice');
	});

	test('a configure request for a new section is parsed like the others', () => {
		const ok = parsePlatformConfigRequest({ ...base, action: 'configure', section: 'signin', set: { GITHUB_CLIENT_ID: 'Iv1.abc123' }, unset: [] });
		expect(ok.ok).toBe(true);
		expect(parsePlatformConfigRequest({ ...base, action: 'configure', section: 'signin', set: { YOAL_SMTP_HOST: 'x' }, unset: [] }).ok).toBe(false);
	});

	test('sign-in apps are saved as a pair or not at all', () => {
		const env = new Map<string, string>();
		const request = { ...base, action: 'configure' as const, section: 'signin' as const, set: { GITHUB_CLIENT_ID: 'Iv1.abc123' }, unset: [] };
		expect(() => applyPlatformConfig(env, request)).toThrow('together');
		expect(applyPlatformConfig(new Map(), { ...request, set: { GITHUB_CLIENT_ID: 'Iv1.abc123', GITHUB_CLIENT_SECRET: 'secret-value-123' } }).sort()).toEqual([
			'GITHUB_CLIENT_ID',
			'GITHUB_CLIENT_SECRET',
		]);
	});

	test('the new on/off settings are Settings → System toggles', () => {
		for (const key of ['YOAL_STEP_UP', 'YOAL_ASSISTANT_DISABLED', 'YOAL_DB_MEMBER_SELF_FENCING'] as const) expect(SYSTEM_TOGGLE_KEYS).toContain(key);
		expect(systemToggleValue('YOAL_DB_MEMBER_SELF_FENCING', { YOAL_DB_MEMBER_SELF_FENCING: 'true' })).toBe(true);
		expect(systemToggleValue('YOAL_STEP_UP', {})).toBe(false);
	});
});

describe('the object-store action', () => {
	test('takes only the chosen kind’s keys, validated, and copy is explicit', () => {
		const r2 = parsePlatformConfigRequest({
			...base,
			action: 'object-store',
			kind: 'r2',
			copy: true,
			set: { R2_BUCKET: 'yoal-ha', R2_ACCESS_KEY_ID: 'AKIA0123456789ABCDEF', R2_ENDPOINT: 'https://s3.eu-west-2.amazonaws.com', R2_REGION: 'eu-west-2' },
		});
		expect(r2.ok).toBe(true);
		expect(parsePlatformConfigRequest({ ...base, action: 'object-store', kind: 'r2', copy: true, set: { YOAL_AZURE_ACCOUNT: 'x' } }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, action: 'object-store', kind: 'r2', set: {} }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, action: 'object-store', kind: 's4', copy: false, set: {} }).ok).toBe(false);
		// The GCS key file path is the helper's to choose, never the request's.
		expect(
			parsePlatformConfigRequest({ ...base, action: 'object-store', kind: 'gcs', copy: false, set: { YOAL_GCS_CREDENTIALS_FILE: '/etc/yoal/x.json' } }).ok,
		).toBe(false);
	});

	test('a GCS key must be a service-account key file', () => {
		expect(validateGcsServiceAccount(JSON.stringify({ type: 'service_account', client_email: 'a@b.iam.gserviceaccount.com', private_key: 'k' }))).toBeNull();
		expect(validateGcsServiceAccount('{"type":"authorized_user"}')).toContain('service-account');
		expect(validateGcsServiceAccount('not json')).toContain('JSON');
	});

	test('Azure names are checked', () => {
		expect(validatePlatformConfigValue('YOAL_AZURE_ACCOUNT', 'yoalprod')).toBeNull();
		expect(validatePlatformConfigValue('YOAL_AZURE_ACCOUNT', 'Yoal_Prod')).not.toBeNull();
		expect(validatePlatformConfigValue('YOAL_AZURE_SAS_TOKEN', '?sv=2024')).toContain('leading ?');
	});
});

describe('the sync action (standby control planes)', () => {
	const digest = 'a'.repeat(64);
	test('carries any dashboard-managed key, and only those', () => {
		expect(platformManagedEnvKeys()).toEqual(expect.arrayContaining(['YOAL_OBJECT_STORE', 'YOAL_AZURE_ACCOUNT', 'YOAL_FEATURE_DISK_POOLS', 'GITHUB_CLIENT_ID']));
		expect(platformManagedEnvKeys()).not.toContain('YOAL_PLATFORM_ORIGIN');
		const ok = parsePlatformConfigRequest({ ...base, action: 'sync', digest, set: { YOAL_SMTP_HOST: 'smtp.example.com' }, unset: ['YOAL_ALERT_EMAIL'] });
		expect(ok.ok).toBe(true);
		expect(parsePlatformConfigRequest({ ...base, action: 'sync', digest, set: { BETTER_AUTH_SECRET: 'x' }, unset: [] }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, action: 'sync', digest: 'short', set: {}, unset: [] }).ok).toBe(false);
		expect(parsePlatformConfigRequest({ ...base, action: 'sync', digest, set: { YOAL_SMTP_PORT: 'abc' }, unset: [] }).ok).toBe(false);
	});
});

describe('node settings (agent.env)', () => {
	test('every node setting validates, and the managed set includes the agent flags', () => {
		expect(validateNodeSetting('YOAL_CADDY_LISTEN', '10.0.0.5:443,:80')).toBeNull();
		expect(validateNodeSetting('YOAL_CADDY_LISTEN', '443')).not.toBeNull();
		expect(validateNodeSetting('YOAL_PIPELINE_ISOLATION', 'container')).toBeNull();
		expect(validateNodeSetting('YOAL_BUILDER_MEMORY_MAX', '2G')).toBeNull();
		expect(validateNodeSetting('YOAL_LOG_DRAIN', 'yes')).not.toBeNull();
		expect(validateNodeSetting('YOAL_GIT_SSH_KEY', '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQ\n-----END OPENSSH PRIVATE KEY-----\n')).toBeNull();
		expect(validateNodeSetting('YOAL_GIT_SSH_KEY', 'ssh-rsa AAAA')).not.toBeNull();
		expect(validateNodeSetting('YOAL_GIT_TOKEN', 'ghp_\nX')).toContain('single line');
		expect(nodeManagedEnvKeys()).toEqual(expect.arrayContaining(['YOAL_FEATURE_PLATFORM_LOGS', 'YOAL_PIPELINES', 'YOAL_GIT_SSH_KEY']));
		expect(new Set(NODE_SETTINGS.map((spec) => spec.key)).size).toBe(NODE_SETTINGS.length);
	});
});
