import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, nodes, projects, storageInstances } from '@yoal/db';
import { DEFAULT_FEATURES, DIRECT_UPLOADS_CAPABILITY, isCloudflareIpv4 } from '@yoal/contracts';
import { eq } from 'drizzle-orm';
import { DirectUploadService } from './direct-uploads.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';
import { DnsProviderError, type DnsProvider, type DnsRecord, type DnsRecordInput } from './steering/dns/provider.ts';

class FakeDns implements DnsProvider {
	readonly kind = 'fake';
	records: DnsRecord[] = [];
	writes: string[] = [];
	fail: DnsProviderError | null = null;
	#next = 1;

	add(name: string, content: string, proxied: boolean): DnsRecord {
		const record: DnsRecord = { id: `r${this.#next++}`, name, type: 'A', content, ttl: 1, proxied };
		this.records.push(record);
		return record;
	}
	at(name: string) {
		return this.records.filter((record) => record.name === name).map(({ content, proxied }) => ({ content, proxied }));
	}
	async listRecords(name: string) {
		if (this.fail) throw this.fail;
		return this.records.filter((record) => record.name === name).map((record) => ({ ...record }));
	}
	async createRecord(input: DnsRecordInput) {
		this.writes.push(`create ${input.name} ${input.content}`);
		return this.add(input.name, input.content, input.proxied);
	}
	async updateRecord(id: string, input: DnsRecordInput) {
		this.writes.push(`update ${input.name} ${input.content} ${input.proxied ? 'proxied' : 'dns-only'}`);
		const record = this.records.find((candidate) => candidate.id === id)!;
		Object.assign(record, { content: input.content, proxied: input.proxied });
		return record;
	}
	async deleteRecord(id: string) {
		const record = this.records.find((candidate) => candidate.id === id);
		if (!record) throw new DnsProviderError('gone', false, 404);
		this.writes.push(`delete ${record.name}`);
		this.records = this.records.filter((candidate) => candidate.id !== id);
	}
}

const ORIGIN = '203.0.113.10';
const UPLOADS = 'uploads.sites.test';
const REGISTRY = 'registry.sites.test';
const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_a', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_a', role: 'owner' });
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup(options: { dns?: FakeDns | null; contentDomain?: string } = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-direct-'));
	const opened = createDb({ path: ':memory:' });
	const dns = options.dns === undefined ? new FakeDns() : options.dns;
	dns?.add('*.sites.test', ORIGIN, true);
	const clock = { now: Date.now() };
	const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
	const core: Core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: options.contentDomain ?? 'sites.test',
			objectStore: store,
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			features: DEFAULT_FEATURES,
			dnsProvider: dns,
			now: () => clock.now,
		},
	});
	cleanups.push(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});
	opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT)');
	opened.sqlite.run("INSERT INTO organization (id, name, slug) VALUES ('org_a', 'Acme', 'acme')");
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'edge').token, name: 'edge' });
	const node = { id: joined.nodeId, token: joined.token };
	const capabilities = (list: string[]) =>
		opened.db.update(nodes).set({ capabilitiesJson: JSON.stringify(list) }).where(eq(nodes.id, node.id)).run();
	return { core, dns: dns!, clock, store, node, db: opened.db, capabilities };
}

describe('direct uploads', () => {
	test('off by default: no records, no provider calls, uploads stay on the platform host', async () => {
		const { core, dns, store } = setup();
		dns.fail = new DnsProviderError('must not be called');
		await core.directUploads.tick();
		expect(core.directUploads.view(admin)).toMatchObject({
			services: { registry: false, storage: false, uploads: false },
			hosts: [],
		});
		expect(await store.presignPut('a.zip', 60)).toStartWith('https://control.test/api/objects/a.zip?');
	});

	test('creates a DNS-only record at the wildcard origin and deletes it when turned off', async () => {
		const { core, dns, node } = setup();
		core.registry.update(admin, { enabled: true, node: node.id });
		const view = await core.directUploads.update(admin, { registry: true });
		expect(view.hosts).toEqual([{ host: REGISTRY, service: 'registry', status: 'direct', managed: true, detail: null }]);
		expect(dns.at(REGISTRY)).toEqual([{ content: ORIGIN, proxied: false }]);

		expect((await core.directUploads.update(admin, { registry: false })).hosts).toEqual([]);
		expect(dns.at(REGISTRY)).toEqual([]);
		expect(dns.at('*.sites.test')).toEqual([{ content: ORIGIN, proxied: true }]);
	});

	test('follows the wildcard when a failover changes it, adding before removing', async () => {
		const { core, dns } = setup();
		await core.directUploads.update(admin, { uploads: true });
		dns.records[0]!.content = '203.0.113.20';
		dns.add('*.sites.test', '203.0.113.21', true);
		dns.writes = [];
		await core.directUploads.reconcile();
		expect(dns.at(UPLOADS)).toEqual([
			{ content: '203.0.113.20', proxied: false },
			{ content: '203.0.113.21', proxied: false },
		]);
		dns.records = dns.records.filter((record) => !(record.name === '*.sites.test' && record.content === '203.0.113.20'));
		await core.directUploads.reconcile();
		expect(dns.at(UPLOADS)).toEqual([{ content: '203.0.113.21', proxied: false }]);
	});

	test('switches a proxied record that points here, and proxies it again when turned off', async () => {
		const { core, dns } = setup();
		dns.add(UPLOADS, ORIGIN, true);
		expect((await core.directUploads.update(admin, { uploads: true })).hosts[0]).toMatchObject({ status: 'direct', managed: true });
		expect(dns.at(UPLOADS)).toEqual([{ content: ORIGIN, proxied: false }]);
		await core.directUploads.update(admin, { uploads: false });
		expect(dns.at(UPLOADS)).toEqual([{ content: ORIGIN, proxied: true }]);
	});

	test('never touches a record that points elsewhere or is already DNS-only', async () => {
		const elsewhere = setup();
		elsewhere.dns.add(UPLOADS, '198.51.100.9', true);
		expect((await elsewhere.core.directUploads.update(admin, { uploads: true })).hosts[0]!.status).toBe('conflict');
		await elsewhere.core.directUploads.update(admin, { uploads: false });
		expect(elsewhere.dns.writes).toEqual([]);

		const own = setup();
		own.dns.add(UPLOADS, '198.51.100.9', false);
		expect((await own.core.directUploads.update(admin, { uploads: true })).hosts[0]).toMatchObject({ status: 'direct', managed: false });
		await own.core.directUploads.update(admin, { uploads: false });
		expect(own.dns.writes).toEqual([]);
	});

	test('signed PUTs move to the upload host only once the path is confirmed; GETs never do', async () => {
		const { core, clock, store, capabilities } = setup();
		await core.directUploads.update(admin, { uploads: true });
		clock.now += 61_000;
		expect(core.directUploads.view(admin).uploadsBlocked).toContain('Update the agent on edge');
		expect(await store.presignPut('a.zip', 60)).toStartWith('https://control.test/');

		capabilities([DIRECT_UPLOADS_CAPABILITY]);
		const url = new URL(await store.presignPut('a.zip', 60));
		expect(url.origin).toBe(`https://${UPLOADS}`);
		expect(store.verify('PUT', 'a.zip', Number(url.searchParams.get('exp')), url.searchParams.get('sig')!)).toBe(true);
		expect(await store.presignGet('a.zip', 60)).toStartWith('https://control.test/');

		await core.directUploads.update(admin, { uploads: false });
		expect(await store.presignPut('a.zip', 60)).toStartWith('https://control.test/');
	});

	test('waits for the ingress route after the record appears', async () => {
		const { core, clock, capabilities } = setup();
		capabilities([DIRECT_UPLOADS_CAPABILITY]);
		await core.directUploads.update(admin, { uploads: true });
		expect(core.directUploads.uploadOrigin()).toBeNull();
		clock.now += 61_000;
		expect(core.directUploads.uploadOrigin()).toBe(`https://${UPLOADS}`);
	});

	test('desired state carries the upload host only to a capable ingress while on', async () => {
		const { core, node, capabilities } = setup();
		await core.directUploads.update(admin, { uploads: true });
		expect('uploadHost' in (await core.nodes.desiredState(node.token))).toBe(false);
		capabilities([DIRECT_UPLOADS_CAPABILITY]);
		expect((await core.nodes.desiredState(node.token)).uploadHost).toBe(UPLOADS);
		await core.directUploads.update(admin, { uploads: false });
		expect('uploadHost' in (await core.nodes.desiredState(node.token))).toBe(false);
	});

	test('tick picks up a storage instance made public, and calls the provider only on change', async () => {
		const { core, dns, node, db } = setup();
		await core.directUploads.update(admin, { storage: true });
		expect(core.directUploads.view(admin).hosts).toEqual([]);
		const created = core.storage.create(admin, { name: 'media', placement: node.id });
		db.update(storageInstances).set({ public: true, publicHost: 'media--s3.sites.test' }).where(eq(storageInstances.id, created.id)).run();
		await core.directUploads.tick();
		expect(dns.at('media--s3.sites.test')).toEqual([{ content: ORIGIN, proxied: false }]);
		dns.fail = new DnsProviderError('must not be called');
		await core.directUploads.tick();
		expect(core.directUploads.view(admin).hosts[0]!.status).toBe('direct');
		dns.fail = null;
		db.update(storageInstances).set({ public: false, publicHost: null }).where(eq(storageInstances.id, created.id)).run();
		await core.directUploads.tick();
		expect(dns.at('media--s3.sites.test')).toEqual([]);
	});

	test('a provider failure is reported, keeps ownership and is retried', async () => {
		const { core, dns, clock } = setup();
		await core.directUploads.update(admin, { uploads: true });
		dns.fail = new DnsProviderError('Cloudflare API 500', true, 500);
		const off = await core.directUploads.update(admin, { uploads: false });
		expect(off.hosts[0]).toMatchObject({ status: 'error', managed: true });
		dns.fail = null;
		clock.now += 61_000;
		await core.directUploads.tick();
		expect(dns.at(UPLOADS)).toEqual([]);
		expect(core.directUploads.view(admin).hosts).toEqual([]);
	});

	test('without a token it checks public DNS instead of writing', async () => {
		const { core } = setup({ dns: null });
		let answer: string[] = ['104.16.1.1'];
		const service = new DirectUploadService(core.ctx, {
			dns: {
				resolve4: async () => {
					if (answer.length === 0) throw new Error('ENOTFOUND');
					return answer;
				},
			},
		});
		expect(await service.update(admin, { uploads: true })).toMatchObject({ automatic: false, hosts: [{ status: 'proxied' }] });
		answer = [];
		expect((await service.refresh(admin)).hosts[0]!.status).toBe('missing');
		answer = [ORIGIN];
		expect((await service.refresh(admin)).hosts[0]).toMatchObject({ status: 'direct', managed: false });
	});

	test('finds the Cloudflare zone from the host and writes there', async () => {
		const { core } = setup({ dns: null });
		core.ctx.config.dnsProvider = undefined;
		core.ctx.config.cloudflareApiToken = 'token-123';
		const posts: unknown[] = [];
		const service = new DirectUploadService(core.ctx, {
			fetch: async (input, init) => {
				const url = new URL(input);
				const name = url.searchParams.get('name');
				if (url.pathname.endsWith('/zones')) return Response.json({ success: true, result: name === 'sites.test' ? [{ id: 'z1', name }] : [] });
				expect(url.pathname).toStartWith('/client/v4/zones/z1/dns_records');
				if (init?.method === 'POST') {
					const body = JSON.parse(String(init.body));
					posts.push(body);
					return Response.json({ success: true, result: { id: 'new', ...body } });
				}
				return Response.json({
					success: true,
					result: name === '*.sites.test' ? [{ id: 'w', name, type: 'A', content: ORIGIN, proxied: true }] : [],
				});
			},
		});
		expect((await service.update(admin, { uploads: true })).hosts[0]).toMatchObject({ status: 'direct', managed: true });
		expect(posts).toEqual([expect.objectContaining({ name: UPLOADS, type: 'A', content: ORIGIN, proxied: false, ttl: 60 })]);
	});

	test('refuses members, temporary domains and a taken upload host', async () => {
		const { core, db } = setup();
		expect(() => core.directUploads.view(member)).toThrow();
		await expect(core.directUploads.update(member, { uploads: true })).rejects.toThrow('platform admin');
		const input = { runtime: 'static', placement: 'auto', productionAccess: 'public', previewAccess: 'platform' } as const;
		await expect(core.projects.create(admin, { ...input, name: 'Uploads', slug: 'uploads' })).rejects.toThrow('reserved');
		const project = await core.projects.create(admin, { ...input, name: 'Files', slug: 'files' });
		db.update(projects).set({ slug: 'uploads' }).where(eq(projects.id, project.id)).run();
		await expect(core.directUploads.update(admin, { uploads: true })).rejects.toThrow('already uses uploads.sites.test');

		const temporary = setup({ contentDomain: '203-0-113-10.sslip.io' });
		await expect(temporary.core.directUploads.update(admin, { uploads: true })).rejects.toThrow('your own content domain');
	});
});

test('isCloudflareIpv4 covers range edges', () => {
	for (const address of ['104.16.0.0', '104.23.255.255', '172.71.255.255', '131.0.75.255', '162.159.1.1']) expect(isCloudflareIpv4(address)).toBe(true);
	for (const address of ['104.15.255.255', '104.28.0.0', '172.72.0.0', '203.0.113.10', '::1', 'x']) expect(isCloudflareIpv4(address)).toBe(false);
});
