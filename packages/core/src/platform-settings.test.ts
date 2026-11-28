import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createDb, nodes, settings } from '@yoal/db';
import { DEFAULT_FEATURES, NODE_ENV_CAPABILITY, type FeatureFlags } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { copyObjects, platformObjectStoreFromEnv } from './platform-object-store.ts';
import { platformEnvChange, platformEnvSnapshot, readPlatformEnv, recordPlatformEnv, recordedConfigDigest } from './platform-env-sync.ts';
import { SteeringOperatorSettings, dnsFailoverSettings } from './steering/operator-settings.ts';
import { readVipSettings } from './steering/vip/core.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-platform-settings-'));
const opened = createDb({ path: ':memory:' });
const features: { -readonly [K in keyof FeatureFlags]: boolean } = { ...DEFAULT_FEATURES };
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.20.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		features,
	},
});
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	for (const key of ['platform:env', 'node-env:fleet', 'ha:steering_vip', 'ha:steering_webhook', 'ha:steering_dns_failover'])
		opened.db.delete(settings).where(eq(settings.key, key)).run();
	features.PLATFORM_LOGS = DEFAULT_FEATURES.PLATFORM_LOGS;
});

describe('dashboard settings on every control-plane host', () => {
	const primaryEnv = {
		YOAL_SMTP_HOST: 'smtp.example.com',
		YOAL_SMTP_PASSWORD: 'secret-password',
		YOAL_FEATURE_DISK_POOLS: '1',
		YOAL_OBJECT_STORE: 'r2',
		R2_BUCKET: 'yoal',
		// Not dashboard-managed: never recorded or synced.
		YOAL_PLATFORM_ORIGIN: 'https://control.test',
		BETTER_AUTH_SECRET: 'never-synced',
	};

	test('the primary records what it runs with, sealed, and only when it changes', () => {
		expect(recordPlatformEnv(core.ctx, primaryEnv, 'node_a')).toBe(true);
		expect(recordPlatformEnv(core.ctx, primaryEnv, 'node_a')).toBe(false);
		const raw = opened.db.select().from(settings).where(eq(settings.key, 'platform:env')).get()!.value;
		expect(raw).not.toContain('secret-password');
		const record = readPlatformEnv(core.ctx)!;
		expect(record.values).toEqual({
			YOAL_SMTP_HOST: 'smtp.example.com',
			YOAL_SMTP_PASSWORD: 'secret-password',
			YOAL_FEATURE_DISK_POOLS: '1',
			YOAL_OBJECT_STORE: 'r2',
			R2_BUCKET: 'yoal',
		});
		expect(recordedConfigDigest(core.ctx)).toBe(record.configDigest);
	});

	test('a standby gets exactly the difference, and nothing once it matches', () => {
		recordPlatformEnv(core.ctx, primaryEnv, 'node_a');
		const record = readPlatformEnv(core.ctx)!;
		const standby = { YOAL_SMTP_HOST: 'old.example.com', YOAL_ALERT_EMAIL: 'ops@example.com', YOAL_PLATFORM_ORIGIN: 'https://control.test' };
		const change = platformEnvChange(record, standby)!;
		expect(change.set).toEqual({ YOAL_SMTP_HOST: 'smtp.example.com', YOAL_SMTP_PASSWORD: 'secret-password', YOAL_FEATURE_DISK_POOLS: '1', YOAL_OBJECT_STORE: 'r2', R2_BUCKET: 'yoal' });
		expect(change.unset).toEqual(['YOAL_ALERT_EMAIL']);
		expect(platformEnvChange(record, { ...standby, ...change.set, YOAL_ALERT_EMAIL: undefined })).toBeNull();
		expect(platformEnvSnapshot({ ...primaryEnv, YOAL_PLATFORM_ORIGIN: 'https://other.test' }).digest).toBe(record.digest);
	});
});

describe('the platform object store from yoal.env', () => {
	test('names the missing key, and copies every object without touching the source', async () => {
		expect(() => platformObjectStoreFromEnv({ YOAL_OBJECT_STORE: 'r2', R2_BUCKET: 'b' }, { dataDir: dir, platformOrigin: 'https://x', objectStoreSecret: 's' })).toThrow(
			'R2_ACCOUNT_ID',
		);
		expect(() => platformObjectStoreFromEnv({ YOAL_OBJECT_STORE: 's3' }, { dataDir: dir, platformOrigin: 'https://x', objectStoreSecret: 's' })).toThrow('must be one of');
		const from = new LocalObjectStore(join(dir, 'from'), 'https://x', 's');
		const to = new LocalObjectStore(join(dir, 'to'), 'https://x', 's');
		await from.put('releases/a.tar', new TextEncoder().encode('aaaa'));
		await from.put('uploads/b.bin', new TextEncoder().encode('bb'));
		await to.put('uploads/b.bin', new TextEncoder().encode('bb'));
		const report = await copyObjects(from, to);
		expect(report).toMatchObject({ copied: 1, skipped: 1, bytes: 4, failedCount: 0 });
		expect(new TextDecoder().decode(await to.get('releases/a.tar'))).toBe('aaaa');
		expect(await from.exists('releases/a.tar')).toBe(true);
		expect((await copyObjects(from, to)).copied).toBe(0);
	});
});

describe('steering settings', () => {
	const steering = new SteeringOperatorSettings(core.ctx);

	test('the VIP is validated, its password sealed and kept when left blank', () => {
		expect(() => steering.saveVip(admin, { address: 'nope', interface: 'eth0', routerId: 51, advertInterval: 1, authPass: 'pw', preferredNodeId: null })).toThrow('IP address');
		expect(() => steering.saveVip(admin, { address: '192.0.2.10', interface: 'eth0', routerId: 300, advertInterval: 1, authPass: 'pw', preferredNodeId: null })).toThrow('1–255');
		expect(() => steering.saveVip(admin, { address: '192.0.2.10', interface: 'eth0', routerId: 51, advertInterval: 1, authPass: 'way-too-long', preferredNodeId: null })).toThrow('8');
		expect(() => steering.saveVip(member, { address: '192.0.2.10', interface: 'eth0', routerId: 51, advertInterval: 1, authPass: 'pw', preferredNodeId: null })).toThrow();
		steering.saveVip(admin, { address: '192.0.2.10/24', interface: 'ens3', routerId: 52, advertInterval: 2, authPass: 'vrrp1', preferredNodeId: null });
		const raw = opened.db.select().from(settings).where(eq(settings.key, 'ha:steering_vip')).get()!.value;
		expect(raw).not.toContain('vrrp1');
		steering.saveVip(admin, { address: '192.0.2.11', interface: 'ens3', routerId: 52, advertInterval: 2, preferredNodeId: null });
		expect(core.ctx.secrets.open('platform', readVipSettings(core.ctx)!.authPassSealed)).toBe('vrrp1');
		expect(steering.view(admin).vip).toMatchObject({ source: 'dashboard', address: '192.0.2.11', passwordSet: true });
		steering.clear(admin, 'vip');
		expect(steering.view(admin).vip.source).not.toBe('dashboard');
	});

	test('the webhook needs https (http only to an allowed private receiver) and a real secret', () => {
		expect(() => steering.saveWebhook(admin, { url: 'http://ops.example.com', secret: 's'.repeat(16), allowHosts: [], allowPrivateNetwork: false })).toThrow('https');
		expect(() => steering.saveWebhook(admin, { url: 'https://ops.example.com', secret: 'short', allowHosts: [], allowPrivateNetwork: false })).toThrow('16');
		steering.saveWebhook(admin, { url: 'https://ops.example.com/yoal', secret: 's'.repeat(20), allowHosts: ['ops.example.com'], allowPrivateNetwork: false });
		expect(steering.view(admin).webhook).toMatchObject({ source: 'dashboard', url: 'https://ops.example.com/yoal', secretSet: true, allowHosts: ['ops.example.com'] });
	});

	test('DNS failover records: the dashboard wins over yoal.env, which wins over the default', () => {
		expect(dnsFailoverSettings(core.ctx, {})).toEqual({ source: 'default', proxied: true, ttlSeconds: 60 });
		expect(dnsFailoverSettings(core.ctx, { YOAL_DNS_FAILOVER_PROXIED: '0', YOAL_DNS_FAILOVER_TTL: '300' })).toEqual({ source: 'environment', proxied: false, ttlSeconds: 300 });
		steering.saveDnsFailover(admin, { proxied: false, ttlSeconds: 120 });
		expect(dnsFailoverSettings(core.ctx, { YOAL_DNS_FAILOVER_TTL: '300' })).toEqual({ source: 'dashboard', proxied: false, ttlSeconds: 120 });
		expect(() => steering.saveDnsFailover(admin, { proxied: true, ttlSeconds: 30 })).toThrow('60');
	});
});

describe('node settings (agent.env)', () => {
	const join = () => {
		const name = `n${Math.random().toString(36).slice(2, 8)}`;
		const node = core.nodes.join({ token: core.nodes.createJoinToken(admin, name).token, name });
		return opened.db.select().from(nodes).where(eq(nodes.id, node.nodeId)).get()!;
	};
	const capable = (row: typeof nodes.$inferSelect) => ({ ...row, capabilitiesJson: JSON.stringify([NODE_ENV_CAPABILITY]) });

	test('nothing reaches an agent until something is set, and never one without the capability', () => {
		const row = join();
		expect(core.nodeEnv.desiredFor(capable(row))).toBeUndefined();
		core.nodeEnv.save(admin, 'fleet', { set: { YOAL_PIPELINE_MAX_JOBS: '4' }, clear: [] });
		expect(core.nodeEnv.desiredFor(capable(row))).toEqual({ digest: core.nodeEnv.payload(row.id).digest });
		expect(core.nodeEnv.desiredFor(row)).toBeUndefined();
	});

	test('a node overrides the fleet; secrets are sealed and kept unless cleared; the agent flags follow System', () => {
		const row = join();
		core.nodeEnv.save(admin, 'fleet', { set: { YOAL_PIPELINE_MAX_JOBS: '4', YOAL_GIT_TOKEN: 'ghp_fleettoken' }, clear: [] });
		core.nodeEnv.save(admin, row.id, { set: { YOAL_PIPELINE_MAX_JOBS: '8' }, clear: [] });
		expect(core.nodeEnv.payload(row.id).values).toEqual({ YOAL_PIPELINE_MAX_JOBS: '8', YOAL_GIT_TOKEN: 'ghp_fleettoken' });
		const raw = opened.db.select().from(settings).where(eq(settings.key, 'node-env:fleet')).get()!.value;
		expect(raw).not.toContain('ghp_fleettoken');
		core.nodeEnv.save(admin, 'fleet', { set: { YOAL_PIPELINE_MAX_JOBS: '4' }, clear: [] });
		expect(core.nodeEnv.payload(row.id).values.YOAL_GIT_TOKEN).toBe('ghp_fleettoken');
		core.nodeEnv.save(admin, 'fleet', { set: { YOAL_PIPELINE_MAX_JOBS: '4' }, clear: ['YOAL_GIT_TOKEN'] });
		expect(core.nodeEnv.payload(row.id).values.YOAL_GIT_TOKEN).toBeUndefined();
		const before = core.nodeEnv.payload(row.id).digest;
		features.PLATFORM_LOGS = !DEFAULT_FEATURES.PLATFORM_LOGS;
		expect(core.nodeEnv.payload(row.id).values.YOAL_FEATURE_PLATFORM_LOGS).toBe(features.PLATFORM_LOGS ? '1' : '0');
		expect(core.nodeEnv.payload(row.id).digest).not.toBe(before);
		expect(() => core.nodeEnv.save(admin, 'fleet', { set: { YOAL_LOG_DRAIN: 'yes' }, clear: [] })).toThrow('must be one of');
		expect(() => core.nodeEnv.save(member, 'fleet', { set: {}, clear: [] })).toThrow();
		expect(core.nodeEnv.view(admin, row.id)).toMatchObject({ values: { YOAL_PIPELINE_MAX_JOBS: '8' }, inherited: { YOAL_PIPELINE_MAX_JOBS: '4' } });
	});
});
