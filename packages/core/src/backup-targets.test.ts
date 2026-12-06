import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-backup-targets-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-04T10:00:00Z');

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
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const secret = 'super-secret-access-key-value';

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Minimal S3 double: head/put/list/delete, with delete denied for the write-only case. */
function fakeS3(options: { deleteStatus?: number } = {}) {
	const objects = new Map<string, Uint8Array>();
	const calls: string[] = [];
	const bucket = 'backups';
	const keyFor = (url: URL) =>
		decodeURIComponent(url.pathname).replace(new RegExp(`^/${bucket}/?`), '');
	const fetchImpl = (async (input: Request | string | URL) => {
		const request = input instanceof Request ? input : new Request(String(input));
		const url = new URL(request.url);
		const key = keyFor(url);
		calls.push(`${request.method} ${key}`);
		if (request.method === 'HEAD') return new Response(null, { status: 200 });
		if (request.method === 'PUT') {
			objects.set(key, new Uint8Array(await request.arrayBuffer()));
			return new Response(null, { status: 200 });
		}
		if (request.method === 'DELETE') {
			if (options.deleteStatus) return new Response('denied', { status: options.deleteStatus });
			objects.delete(key);
			return new Response(null, { status: 204 });
		}
		if (request.method === 'GET' && url.searchParams.has('list-type')) {
			const prefix = url.searchParams.get('prefix') ?? '';
			const contents = [...objects.entries()]
				.filter(([name]) => name.startsWith(prefix))
				.map(
					([name, data]) =>
						`<Contents><Key>${name}</Key><LastModified>2026-01-02T03:04:05.000Z</LastModified><Size>${data.byteLength}</Size></Contents>`,
				)
				.join('');
			return new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`);
		}
		return new Response('missing', { status: 404 });
	}) as typeof fetch;
	return { fetchImpl, calls, objects };
}

const remote = fakeS3();

function s3Input(name: string, extra: Record<string, unknown> = {}) {
	return {
		name,
		kind: 's3' as const,
		endpoint: 'https://s3.example.test',
		bucket: 'backups',
		pathPrefix: 'yoal/backups',
		accessKeyId: 'AKIAEXAMPLE',
		secretAccessKey: secret,
		...extra,
	};
}

describe('backup targets', () => {
	test('seals credentials and never returns them in a view', () => {
		core.ctx.config.storageFetch = remote.fetchImpl;
		const created = core.backupTargets.create(owner, s3Input('org-s3'));
		expect(created.credentials?.secretAccessKey).toBe(secret);
		expect(created.target).toMatchObject({
			orgId: 'org_1',
			name: 'org-s3',
			kind: 's3',
			hasCredentials: true,
			status: 'pending',
			pathPrefix: 'yoal/backups',
		});
		expect(JSON.stringify(created.target)).not.toContain(secret);
		expect(JSON.stringify(core.backupTargets.list(owner))).not.toContain(secret);
		expect(JSON.stringify(core.backupTargets.get(owner, created.target.id))).not.toContain(secret);

		const row = opened.sqlite
			.query<{ access_key_sealed: string; secret_sealed: string }, [string]>(
				'SELECT access_key_sealed, secret_sealed FROM backup_targets WHERE id = ?',
			)
			.get(created.target.id)!;
		expect(row.secret_sealed).not.toContain(secret);
		// It opens with the org key.
		expect(core.secrets.open('org_1', row.secret_sealed)).toBe(secret);

		const audits = opened.sqlite
			.query<{ args_json: string }, []>("SELECT args_json FROM audit_log WHERE action = 'backup-target.create'")
			.all();
		expect(JSON.stringify(audits)).not.toContain(secret);
	});
});
