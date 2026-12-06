import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StorageAdmin, StorageReplicationDesired, WorkloadObjectStorage } from '@yoal/contracts';
import { StorageApiError, type StorageTarget } from './storage-admin.ts';
import {
	StorageReplicator,
	compareKeys,
	type ReplicaHead,
	type ReplicaObject,
	type ReplicaRead,
	type ReplicaStore,
	type S3ReplicaStoreOptions,
} from './storage-replicator.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-replicator-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

interface Stored {
	body: Uint8Array;
	etag: string;
	lastModified: number;
	headers: Record<string, string>;
}

/** In-memory S3 side: byte-ordered listings with small pages, multipart ETags like S3. */
class MemoryStore implements ReplicaStore {
	readonly buckets = new Map<string, Map<string, Stored>>();
	readonly calls: string[] = [];
	readonly listCalls: Array<{ bucket: string; startAfter: string | null }> = [];
	failList: string | null = null;
	pageSize = 2;
	clock = 1_000;
	private uploads = new Map<string, { bucket: string; key: string; headers: Record<string, string>; parts: Map<number, Uint8Array> }>();

	bucket(name: string): Map<string, Stored> {
		let bucket = this.buckets.get(name);
		if (!bucket) {
			bucket = new Map();
			this.buckets.set(name, bucket);
		}
		return bucket;
	}

	put(bucket: string, key: string, text: string | Uint8Array, headers: Record<string, string> = {}, lastModified = this.clock++) {
		const body = typeof text === 'string' ? new TextEncoder().encode(text) : text;
		this.bucket(bucket).set(key, { body, etag: md5(body), lastModified, headers });
	}

	text(bucket: string, key: string): string | undefined {
		const object = this.buckets.get(bucket)?.get(key);
		return object ? new TextDecoder().decode(object.body) : undefined;
	}

	async listObjects(bucket: string, options: { startAfter?: string | null; token?: string | null }) {
		if (this.failList === bucket) throw new StorageApiError('GET /x -> 500 InternalError', 500, 'InternalError');
		if (!options.token) this.listCalls.push({ bucket, startAfter: options.startAfter ?? null });
		const keys = [...(this.buckets.get(bucket)?.keys() ?? [])].sort(compareKeys);
		const after = options.token ?? options.startAfter ?? null;
		const from = after === null ? keys : keys.filter((key) => compareKeys(key, after) > 0);
		const page = from.slice(0, this.pageSize);
		const objects: ReplicaObject[] = page.map((key) => {
			const stored = this.buckets.get(bucket)!.get(key)!;
			return { key, size: stored.body.length, etag: stored.etag, lastModified: stored.lastModified };
		});
		return { objects, next: from.length > page.length ? page[page.length - 1]! : null };
	}

	async headObject(bucket: string, key: string): Promise<ReplicaHead | null> {
		const stored = this.buckets.get(bucket)?.get(key);
		return stored ? { size: stored.body.length, etag: stored.etag, headers: { ...stored.headers } } : null;
	}

	async getObject(bucket: string, key: string, options: { range?: [number, number]; ifMatch?: string | null } = {}): Promise<ReplicaRead | null> {
		const stored = this.buckets.get(bucket)?.get(key);
		if (!stored) return null;
		if (options.ifMatch && options.ifMatch !== stored.etag) throw new StorageApiError('412 PreconditionFailed', 412, 'PreconditionFailed');
		this.calls.push(`get:${key}${options.range ? `:${options.range[0]}-${options.range[1]}` : ''}`);
		const body = options.range ? stored.body.slice(options.range[0], options.range[1] + 1) : stored.body;
		return { body, etag: stored.etag, headers: { ...stored.headers } };
	}

	async putObject(bucket: string, key: string, body: Uint8Array, headers: Record<string, string>) {
		this.calls.push(`put:${key}`);
		this.put(bucket, key, body, headers);
	}

	async createMultipart(bucket: string, key: string, headers: Record<string, string>) {
		const id = `up-${this.uploads.size + 1}`;
		this.uploads.set(id, { bucket, key, headers, parts: new Map() });
		this.calls.push(`mpu:${key}`);
		return id;
	}

	async uploadPart(_bucket: string, _key: string, uploadId: string, partNumber: number, body: Uint8Array) {
		this.uploads.get(uploadId)!.parts.set(partNumber, body);
		this.calls.push(`part:${partNumber}`);
		return `"${md5(body)}"`;
	}

	async completeMultipart(_bucket: string, _key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>) {
		const upload = this.uploads.get(uploadId)!;
		const chunks = parts.map((part) => upload.parts.get(part.partNumber)!);
		const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
		let offset = 0;
		for (const chunk of chunks) {
			body.set(chunk, offset);
			offset += chunk.length;
		}
		this.bucket(upload.bucket).set(upload.key, {
			body,
			etag: `${md5(body)}-${parts.length}`,
			lastModified: this.clock++,
			headers: upload.headers,
		});
		this.uploads.delete(uploadId);
		this.calls.push(`complete:${upload.key}`);
	}

	async abortMultipart(_bucket: string, _key: string, uploadId: string) {
		this.uploads.delete(uploadId);
		this.calls.push('abort');
	}

	async deleteObjects(bucket: string, keys: string[]) {
		this.calls.push(`delete:${keys.join(',')}`);
		for (const key of keys) this.buckets.get(bucket)?.delete(key);
	}
}

function md5(body: Uint8Array): string {
	return createHash('md5').update(body).digest('hex');
}

const admin = (replication: Record<string, string>): StorageAdmin => ({
	rootAccessKeyId: 'SKRLOCALROOT',
	rootSecretAccessKey: 'local-root-secret',
	port: 19001,
	keysVersion: 'a'.repeat(64),
	users: {},
	replication,
});

const link = (overrides: Partial<StorageReplicationDesired> = {}): StorageReplicationDesired => ({
	id: 'srp_1',
	direction: 'push',
	peerId: 'st_peer',
	endpoint: 'http://10.47.1.3:8080',
	host: 's3-peer.storage.internal',
	accessKeyId: 'SKFLINKKEY',
	buckets: ['media'],
	intervalSeconds: 900,
	deletes: true,
	...overrides,
});

function targetWith(links: StorageReplicationDesired[], secrets: Record<string, string> = { srp_1: 'link-secret' }): StorageTarget {
	const desired: WorkloadObjectStorage = {
		engine: 'rustfs',
		version: '1.0.4',
		buckets: [],
		users: [],
		deleteBuckets: [],
		keysVersion: 'a'.repeat(64),
		replication: links,
	};
	return { id: 'st_local', activationVersion: 'v1', port: 19001, status: 'running', admin: admin(secrets), desired, notificationsTarget: false };
}

function setup(options: { links?: StorageReplicationDesired[]; secrets?: Record<string, string>; name: string; partBytes?: number }) {
	const local = new MemoryStore();
	const peer = new MemoryStore();
	let clock = Date.parse('2026-11-07T10:00:00Z');
	let target = targetWith(options.links ?? [link()], options.secrets);
	const built: S3ReplicaStoreOptions[] = [];
	const statePath = join(dir, `${options.name}.json`);
	const replicator = new StorageReplicator({
		source: { storageTargets: () => [target] },
		statePath,
		storeFor: (store) => {
			built.push(store);
			return store.host ? peer : local;
		},
		now: () => clock,
		...(options.partBytes ? { partBytes: options.partBytes } : {}),
	});
	return {
		local,
		peer,
		replicator,
		built,
		statePath,
		advance: (ms: number) => (clock += ms),
		now: () => clock,
		setTarget: (next: StorageTarget) => (target = next),
	};
}

describe('storage replicator', () => {
	test('a failed source listing never deletes from the target', async () => {
		const ctx = setup({ name: 'list-fail' });
		ctx.peer.put('media', 'keep.txt', 'still here');
		ctx.local.failList = 'media';
		await ctx.replicator.tick();
		expect(ctx.peer.text('media', 'keep.txt')).toBe('still here');
		const [report] = ctx.replicator.pendingReports();
		expect(report).toMatchObject({ status: 'error', lastSyncAt: null });
		expect(report!.error).toContain('listing the source');
		expect(report!.buckets[0]).toMatchObject({ name: 'media', status: 'error' });

		// Retried after a minute, not at the next tick.
		ctx.local.failList = null;
		ctx.advance(15_000);
		await ctx.replicator.tick();
		expect(ctx.peer.text('media', 'keep.txt')).toBe('still here');
		ctx.advance(60_000);
		await ctx.replicator.tick();
		expect(ctx.peer.text('media', 'keep.txt')).toBeUndefined();
		expect(ctx.replicator.pendingReports()[0]).toMatchObject({ status: 'in-sync', error: null });
	});

	test('error text never carries a secret', async () => {
		const ctx = setup({ name: 'scrub' });
		ctx.local.put('media', 'x.txt', 'x');
		ctx.peer.putObject = async () => {
			throw new Error('upstream echoed link-secret and local-root-secret');
		};
		await ctx.replicator.tick();
		const text = JSON.stringify(ctx.replicator.pendingReports());
		expect(text).not.toContain('link-secret');
		expect(text).not.toContain('local-root-secret');
	});
});
