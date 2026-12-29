import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES, parseAiObjectUri } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';
import { mediaType } from './work.ts';

const PDF = new TextEncoder().encode('%PDF-1.7 two pages');
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

/** Just enough S3: objects with a type, an ETag and tags. */
class FakeStore {
	readonly objects = new Map<string, { body: Uint8Array; type: string; etag: string; tags?: string }>();
	put(path: string, body: Uint8Array, type = 'application/octet-stream', etag = `e${this.objects.size}`): void {
		this.objects.set(path, { body, type, etag });
	}
	fetch = (async (input: string, init: { method: string; headers: Headers; body?: ArrayBuffer }) => {
		const url = new URL(input);
		const path = decodeURIComponent(url.pathname);
		if (init.method === 'GET') {
			const found = this.objects.get(path);
			if (!found) return new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 });
			return new Response(found.body.slice().buffer as ArrayBuffer, {
				headers: { 'content-type': found.type, etag: `"${found.etag}"` },
			});
		}
		if (init.method === 'PUT' && url.searchParams.has('tagging')) {
			this.objects.get(path)!.tags = new TextDecoder().decode(init.body);
			return new Response('');
		}
		const from = init.headers.get('x-amz-copy-source');
		if (init.method === 'PUT' && from) {
			const source = this.objects.get(decodeURIComponent(from))!;
			if (init.headers.get('x-amz-copy-source-if-match') !== `"${source.etag}"`) return new Response('', { status: 412 });
			this.objects.set(path, { ...source });
			return new Response('<CopyObjectResult/>');
		}
		if (init.method === 'PUT') {
			this.put(path, new Uint8Array(init.body!), init.headers.get('content-type') ?? undefined);
			return new Response('', { headers: { etag: '"new"' } });
		}
		for (const [, key] of new TextDecoder().decode(init.body).matchAll(/<Key>([^<]+)<\/Key>/g))
			this.objects.delete(`${path}/${key}`);
		return new Response('<DeleteResult></DeleteResult>');
	}) as unknown as typeof fetch;
}

interface Call {
	path: string;
	claims: Record<string, unknown>;
	fields: Record<string, unknown>;
	file?: { type: string; bytes: number };
}

let dir: string;
let core: Core;
let store: FakeStore;
let calls: Call[];
let answer: (call: Call) => Response | Promise<Response>;
const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_1', role: 'owner', platformAdmin: true });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_v', orgId: 'org_1', role: 'viewer', platformAdmin: false });
const sqlite = () => core.ctx.sqlite;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'yoal-ai-work-'));
	const opened = createDb({ path: ':memory:' });
	store = new FakeStore();
	core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.24.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(9),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.24.0',
			features: { ...DEFAULT_FEATURES },
			storageFetch: store.fetch,
		},
	});
	const now = Date.now();
	const secret = core.ctx.secrets.seal('org_1', 'root-secret');
	sqlite().run(
		`INSERT INTO storage_instances (id, org_id, name, engine, version, node_id, host_port, memory_mb, cpus, storage_mb, status, root_access_key, root_secret, created_by, created_at, updated_at)
		 VALUES ('str_1', 'org_1', 'media', 'rustfs', '1.0', 'nod_1', 19001, 512, 1, 10240, 'running', 'root', ?, 'user_admin', ?, ?)`,
		[secret, now, now],
	);
	sqlite().run(
		"INSERT INTO storage_buckets (id, storage_id, org_id, name, created_by, created_at) VALUES ('bkt_1', 'str_1', 'org_1', 'files', 'user_admin', ?)",
		[now],
	);
	calls = [];
	answer = () => Response.json({ ok: true });
	core.ai.work.seams = {
		retryWaitsMs: [1, 1],
		gatewayFetch: (async (input: string, init: { headers: Record<string, string>; body: FormData | string }) => {
			const [, payload] = init.headers.authorization!.replace('Bearer ', '').split('.');
			const call: Call = {
				path: new URL(input).host + new URL(input).pathname,
				claims: JSON.parse(Buffer.from(payload!, 'base64url').toString()),
				fields: {},
			};
			if (typeof init.body === 'string') call.fields = JSON.parse(init.body);
			else
				for (const [name, value] of init.body.entries() as Iterable<[string, string | Blob]>) {
					if (typeof value === 'string') call.fields[name] = value;
					else call.file = { type: value.type, bytes: value.size };
				}
			calls.push(call);
			return answer(call);
		}) as unknown as typeof fetch,
	};
});

afterEach(() => {
	core.ctx.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

async function runQueued(): Promise<void> {
	core.ai.work.tick();
	await core.ai.work.settled();
}

describe('batch jobs (D534)', () => {
	test('a queued job runs through the gateway as its org, and its results are readable and in the bucket', async () => {
		store.put('/files/in/a b.pdf', PDF);
		answer = () => Response.json({ pages: [{ text: 'Invoice' }] });
		const job = core.ai.products.createJob(admin, {
			task: 'read',
			model: 'ocr',
			inputs: [{ object: 'yoal://media/files/in/a b.pdf', customId: 'one' }, { url: 'https://files.example/b.pdf' }],
			outputPrefix: 'yoal://media/files/out/',
			options: { maxPages: 3 },
		});
		await runQueued();

		const done = core.ai.products.getJob(admin, job.id);
		expect(done).toMatchObject({ status: 'completed', completedItems: 2, failedItems: 0, error: null });
		const lines = done.resultsJsonl!.split('\n').map((line) => JSON.parse(line));
		expect(lines[0]).toEqual({
			index: 0,
			custom_id: 'one',
			source: 'yoal://media/files/in/a b.pdf',
			ok: true,
			result: { pages: [{ text: 'Invoice' }] },
		});
		expect(new TextDecoder().decode(store.objects.get(`/files/out/${job.id}.jsonl`)!.body)).toBe(`${done.resultsJsonl}\n`);

		expect(calls[0]).toMatchObject({
			path: 'ai.sites.test/v1/read',
			claims: { aud: 'ai', org_id: 'org_1' },
			fields: { model: 'ocr', max_pages: '3' },
			// The upload had no type: the first bytes say what it is.
			file: { type: 'application/pdf', bytes: PDF.byteLength },
		});
		// The gateway fetches a URL itself, behind its own egress check.
		expect(calls[1]!.fields).toMatchObject({ input: { url: 'https://files.example/b.pdf' }, max_pages: 3 });

		// Lists carry the size, not the results.
		const [listed] = core.ai.products.listJobs(admin);
		expect(listed!.resultsJsonl).toBeNull();
		expect(listed!.resultsBytes).toBe(Buffer.byteLength(done.resultsJsonl!));
	});

	test('a busy model is tried again; a refusal and an error behind an early 200 are the item’s result', async () => {
		let busy = 2;
		answer = ({ fields }) => {
			const url = (fields.input as { url: string }).url;
			if (url.endsWith('busy')) return busy-- > 0 ? new Response('', { status: 503 }) : Response.json({ pages: [] });
			if (url.endsWith('late')) return Response.json({ error: { message: 'It ran out of memory.' } });
			return Response.json({ error: { message: 'Not a PDF.' } }, { status: 400 });
		};
		const job = core.ai.products.createJob(admin, {
			task: 'read',
			model: 'ocr',
			inputs: ['busy', 'late', 'bad'].map((name) => ({ url: `https://files.example/${name}` })),
		});
		await runQueued();
		const done = core.ai.products.getJob(admin, job.id);
		expect(done).toMatchObject({ status: 'completed', completedItems: 1, failedItems: 2 });
		expect(done.resultsJsonl!.split('\n').map((line) => JSON.parse(line).error)).toEqual([
			undefined,
			'It ran out of memory.',
			'Not a PDF.',
		]);
		expect(calls).toHaveLength(5);
	});

	test('a job the last process left running goes on after its stored results', async () => {
		const job = core.ai.products.createJob(admin, {
			task: 'read',
			model: 'ocr',
			inputs: [{ url: 'https://files.example/1' }, { url: 'https://files.example/2' }],
		});
		sqlite().run(`UPDATE ai_jobs SET status = 'running', completed_items = 1, results_jsonl = '{"index":0}' WHERE id = ?`, [job.id]);
		await runQueued();
		const done = core.ai.products.getJob(admin, job.id);
		expect(done).toMatchObject({ status: 'completed', completedItems: 2 });
		expect(done.resultsJsonl!.split('\n').map((line) => JSON.parse(line).index)).toEqual([0, 1]);
		expect(calls).toHaveLength(1);
	});

	test('cancelling stops after the item in hand and keeps the earlier results', async () => {
		const job = core.ai.products.createJob(admin, {
			task: 'read',
			model: 'ocr',
			inputs: [1, 2, 3].map((n) => ({ url: `https://files.example/${n}` })),
		});
		answer = () => {
			if (calls.length === 2) core.ai.products.cancelJob(admin, job.id);
			return Response.json({ n: calls.length });
		};
		await runQueued();
		expect(calls).toHaveLength(2);
		const done = core.ai.products.getJob(admin, job.id);
		expect(done.status).toBe('cancelled');
		expect(done.resultsJsonl!.split('\n')).toHaveLength(1);
	});

	test('one org runs one job at a time, and idle ticks do not read the queue', async () => {
		const create = () => core.ai.products.createJob(admin, { task: 'read', model: 'ocr', inputs: [{ url: 'https://files.example/1' }] });
		let release = () => {};
		answer = () => new Promise((resolve) => (release = () => resolve(Response.json({}))));
		create();
		create();
		core.ai.work.tick();
		core.ai.work.tick();
		await Bun.sleep(5);
		expect(calls).toHaveLength(1);
		answer = () => Response.json({});
		release();
		await core.ai.work.settled();
		await runQueued();
		expect(calls).toHaveLength(2);
		expect(core.ai.products.listJobs(admin).every((job) => job.status === 'completed')).toBe(true);
	});

	test('objects are checked against the person who asks, before anything is queued', () => {
		const job = (principal: typeof admin, object: string, outputPrefix?: string) => () =>
			core.ai.products.createJob(principal, { task: 'read', model: 'ocr', inputs: [{ object }], outputPrefix });
		expect(job(admin, 'yoal://nope/files/a.pdf')).toThrow('nope');
		expect(job(admin, 's3://media/files/a.pdf')).toThrow('yoal://<storage>/<bucket>/<key>');
		expect(job(admin, 'yoal://media/files')).toThrow('yoal://<storage>/<bucket>/<key>');
		expect(job(viewer, 'yoal://media/files/a.pdf', 'yoal://media/files/out')).toThrow();
		expect(core.ai.products.listJobs(admin)).toEqual([]);
	});

	test('finished work is dropped after 30 days', async () => {
		core.ai.products.createJob(admin, { task: 'read', model: 'ocr', inputs: [{ url: 'https://files.example/1' }] });
		await runQueued();
		core.ai.work.prune();
		expect(core.ai.products.listJobs(admin)).toHaveLength(1);
		sqlite().run('UPDATE ai_jobs SET finished_at = finished_at - 31 * 86400000');
		core.ai.work.prune();
		expect(core.ai.products.listJobs(admin)).toEqual([]);
	});
});

describe('upload rules (D534)', () => {
	const flagged = (value: boolean) => () => Response.json({ results: [{ flagged: value }] });
	const upload = (key: string, etag: string) => {
		store.put(`/files/${key}`, JPEG, 'image/jpeg', etag);
		return core.ai.products.onStorageObjectCreated('str_1', 'files', key, etag);
	};
	const runs = () => core.ai.products.listUploadRuns(admin);

	beforeEach(() => {
		core.ai.products.createUploadRule(admin, {
			name: 'photos',
			storage: 'media',
			bucket: 'files',
			prefix: 'staging/',
			action: 'moderate',
			quarantinePrefix: 'quarantine/',
			approvePrefix: 'public/',
		});
	});

	test('a flagged upload is moved, tagged and explained; a clean one is let through', async () => {
		upload('staging/bad.jpg', 'e1');
		answer = flagged(true);
		await runQueued();
		expect(calls[0]).toMatchObject({ path: 'ai.sites.test/v1/moderations', fields: { model: 'yoal/nsfw', threshold: '0.7' } });
		expect([...store.objects.keys()].sort()).toEqual(['/files/quarantine/bad.jpg', '/files/quarantine/bad.jpg.yoal-ai.json']);
		expect(store.objects.get('/files/quarantine/bad.jpg')!.tags).toContain('<Value>flagged</Value>');

		upload('staging/good.jpg', 'e2');
		answer = flagged(false);
		await runQueued();
		expect(store.objects.has('/files/public/good.jpg')).toBe(true);
		expect(store.objects.has('/files/staging/good.jpg')).toBe(false);
		expect(runs().map((run) => [run.status, run.flagged])).toContainEqual(['completed', false]);
	});

	test('the store’s own upload event is enough: no event rule is needed beside the AI rule', async () => {
		store.put('/files/staging/a b.jpg', JPEG, 'image/jpeg', 'e9');
		const event = (key: string) =>
			JSON.stringify({
				Records: [{ eventName: 's3:ObjectCreated:Put', s3: { bucket: { name: 'files' }, object: { key, size: 7, eTag: 'e9' } } }],
			});
		const send = (key: string) =>
			core.events.ingestStorage('str_1', `Bearer ${core.events.storageNotifyToken('str_1')}`, event(key));
		expect(send('elsewhere/a.jpg')).toBe(0);
		expect(send('staging/a+b.jpg')).toBe(1);
		answer = flagged(false);
		await runQueued();
		expect(store.objects.has('/files/public/a b.jpg')).toBe(true);
	});

	test('a file swapped while it was being checked is not let through', async () => {
		upload('staging/a.jpg', 'e1');
		answer = () => {
			store.put('/files/staging/a.jpg', JPEG, 'image/jpeg', 'swapped');
			return flagged(false)();
		};
		await runQueued();
		expect(store.objects.has('/files/public/a.jpg')).toBe(false);
		expect(runs()[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('changed while') });
	});

	test('the same file sent again after it was moved is checked again; a second delivery changes nothing', async () => {
		answer = flagged(false);
		expect(upload('staging/a.jpg', 'e1')).toHaveLength(1);
		expect(core.ai.products.onStorageObjectCreated('str_1', 'files', 'staging/a.jpg', 'e1')).toEqual([]);
		await runQueued();
		expect(upload('staging/a.jpg', 'e1')).toHaveLength(1);
		await runQueued();
		expect(store.objects.has('/files/staging/a.jpg')).toBe(false);
		core.ai.products.onStorageObjectCreated('str_1', 'files', 'staging/a.jpg', 'e1');
		await runQueued();
		expect(calls).toHaveLength(2);
		expect(runs()).toHaveLength(1);
		expect(runs()[0]).toMatchObject({ status: 'completed', movedToKey: 'public/a.jpg' });
	});
});

test('object addresses and file types', () => {
	expect(parseAiObjectUri('yoal://s/b/a/b c.pdf')).toEqual({ storage: 's', bucket: 'b', key: 'a/b c.pdf' });
	expect(parseAiObjectUri('yoal://s/b')).toEqual({ storage: 's', bucket: 'b', key: '' });
	expect(parseAiObjectUri('https://s/b/c')).toBeNull();
	expect(mediaType(PDF, 'application/octet-stream')).toBe('application/pdf');
	expect(mediaType(JPEG)).toBe('image/jpeg');
	expect(mediaType(new Uint8Array([1]), 'audio/mpeg; x=1')).toBe('audio/mpeg');
});
