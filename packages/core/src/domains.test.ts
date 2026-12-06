import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import {
	DomainService,
	type CloudflareClient,
	type CloudflareRecord,
	type CloudflareRecordInput,
	type DnsResolver,
} from './domains.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-domains-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

const normalize = (value: string) => value.trim().toLowerCase().replace(/\.$/, '');

class FakeDns implements DnsResolver {
	private readonly txt = new Map<string, string[][]>();
	private readonly cname = new Map<string, string[]>();
	private readonly a = new Map<string, string[]>();

	setTxt(name: string, value: string): void {
		this.txt.set(normalize(name), [[value]]);
	}

	setCname(name: string, target: string): void {
		this.cname.set(normalize(name), [target]);
	}

	setA(name: string, address: string): void {
		this.a.set(normalize(name), [address]);
	}

	async resolveTxt(name: string): Promise<string[][]> {
		const value = this.txt.get(normalize(name));
		if (!value) throw new Error('ENODATA');
		return value;
	}

	async resolveCname(name: string): Promise<string[]> {
		const value = this.cname.get(normalize(name));
		if (!value) throw new Error('ENODATA');
		return value;
	}

	async resolve4(name: string): Promise<string[]> {
		const value = this.a.get(normalize(name));
		if (!value) throw new Error('ENODATA');
		return value;
	}
}

class FakeCloudflare implements CloudflareClient {
	readonly records: CloudflareRecord[] = [];
	creates = 0;
	updates = 0;
	deletes = 0;
	failCreate = false;
	private sequence = 0;

	async findRecord(name: string): Promise<CloudflareRecord | null> {
		return this.records.find((record) => normalize(record.name) === normalize(name)) ?? null;
	}

	async createRecord(input: CloudflareRecordInput): Promise<CloudflareRecord> {
		if (this.failCreate) throw new Error('Cloudflare is down');
		this.creates += 1;
		const record: CloudflareRecord = { id: `cf_${++this.sequence}`, ...input };
		this.records.push(record);
		return record;
	}

	async updateRecord(id: string, input: CloudflareRecordInput): Promise<CloudflareRecord> {
		const index = this.records.findIndex((record) => record.id === id);
		if (index === -1) throw new Error('Record not found');
		this.updates += 1;
		const record: CloudflareRecord = { id, ...input };
		this.records[index] = record;
		return record;
	}

	async deleteRecord(id: string): Promise<void> {
		const index = this.records.findIndex((record) => record.id === id);
		if (index === -1) throw new Error('Record not found');
		this.deletes += 1;
		this.records.splice(index, 1);
	}
}

const dns = new FakeDns();
const cloudflare = new FakeCloudflare();
const service = new DomainService(core.ctx, { dns, cloudflare, cloudflareZoneName: 'example.com' });

beforeAll(async () => {
	await core.projects.create(principal, {
		name: 'Blog',
		slug: 'blog',
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('custom domains', () => {
	test('rejects hosts on the platform or content domain before touching DNS', async () => {
		for (const hostname of ['control.test', 'foo.control.test', 'sites.test', 'evil.sites.test'])
			await expect(
				service.create(principal, { project: 'blog', hostname, redirectWww: false }),
			).rejects.toMatchObject({ code: 'validation' });

		await expect(
			service.create(principal, { project: 'blog', hostname: 'not a host', redirectWww: false }),
		).rejects.toMatchObject({ code: 'validation' });
	});
});
