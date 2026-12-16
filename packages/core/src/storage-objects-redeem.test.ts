import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/** One-time share links only spend a download when the object is actually served (bug #53). */

const dir = mkdtempSync(join(tmpdir(), 'yoal-share-redeem-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.parse('2026-12-16T10:00:00Z');
let upstream: Response[] = [];
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		features: { ...DEFAULT_FEATURES, OBJECT_BROWSER: true, ORG_NETWORKS: true, SERVICE_ENDPOINTS: false },
		storageFetch: (async () => upstream.shift() ?? new Response('gone', { status: 404 })) as unknown as typeof fetch,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('one-time share links', () => {
	test('a failed upstream fetch does not spend the download', async () => {
		core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
		core.storage.create(owner, { name: 'media', buckets: ['uploads'] });
		const link = await core.storageObjects.share(owner, 'media', 'uploads', {
			method: 'GET',
			key: 'report.txt',
			expiresIn: 600,
			maxDownloads: 1,
		});
		const token = new URL(link.url).pathname.split('/').at(-1)!;

		upstream = [new Response('missing', { status: 404 })];
		const failed = await core.storageObjects
			.redeem(token, new Request(link.url, { method: 'GET' }))
			.catch((error: unknown) => error);
		expect(failed).toBeInstanceOf(Error);

		upstream = [new Response('hello', { status: 200 })];
		const served = await core.storageObjects.redeem(token, new Request(link.url, { method: 'GET' }));
		expect(served.status).toBe(200);
		expect(await served.text()).toBe('hello');

		upstream = [new Response('hello', { status: 200 })];
		const limited = await core.storageObjects
			.redeem(token, new Request(link.url, { method: 'GET' }))
			.catch((error: unknown) => error);
		expect(limited).toMatchObject({ code: 'share_limit', status: 410 });
	});
});
