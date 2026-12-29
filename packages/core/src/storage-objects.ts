import { and, eq } from 'drizzle-orm';
import { storageBuckets, storageInstances, storageShareLinks } from '@yoal/db';
import {
	STORAGE_REGION,
	storageFolderSchema,
	storageGatewayHost,
	storageObjectKeySchema,
	type Principal,
	type StorageObjectDelete,
	type StorageObjectList,
	type StorageObjectStat,
	type StoragePresign,
	type StorageDirectUploadPlan,
	STORAGE_SINGLE_PUT_MAX_BYTES,
	corsAllowsBrowserPut,
	storageDirectUploadSchema,
	storageMultipartFinishSchema,
	storageMultipartPartCount,
	storageMultipartPartSize,
	storageMultipartPartsSchema,
	type BucketCorsRule,
	type StorageShareLink,
	type StorageShareLinkRequest,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError } from './errors.ts';
import type { StorageRow } from './storage-instances.ts';
import { S3Client, presignPublicUrl } from './storage-s3.ts';
import { newId, parseJson, randomToken, sha256Hex } from './util.ts';

type BucketRow = typeof storageBuckets.$inferSelect;

/**
 * The control plane's object browser (D82): list, stat, download, upload, delete and folder
 * creation for one managed storage instance.
 *
 * Every request goes through the instance's node gateway with the root key. The root key never
 * leaves the control plane; downloads are streamed back to the browser and uploads are capped.
 * Mutations are audited; reads are not (they would drown the audit log).
 */
function formatLimit(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${Math.floor(bytes / 1024 / 1024)} MB` : `${bytes} bytes`;
}

/**
 * Response headers for a redeemed GET share link. These links are served from the platform origin,
 * and the stored content type is whatever the uploader chose. An uploaded HTML or SVG file must
 * never render there as a document: it would run with the viewer's dashboard session. So every
 * redemption is a sandboxed attachment, and only a fixed set of upstream headers is passed on.
 */
export function shareDownloadHeaders(key: string, upstream: Headers): Headers {
	const headers = new Headers();
	for (const name of ['content-type', 'content-length', 'etag', 'last-modified']) {
		const value = upstream.get(name);
		if (value) headers.set(name, value);
	}
	if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
	const filename = key.split('/').pop() || 'download';
	const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, '_');
	headers.set('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
	headers.set('content-security-policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
	headers.set('x-content-type-options', 'nosniff');
	headers.set('cache-control', 'private, no-store');
	return headers;
}

export class StorageObjectsService {
	constructor(private readonly ctx: CoreContext) {}

	private client(row: StorageRow): S3Client {
		return new S3Client({
			endpoint:
				this.ctx.config.storageGatewayUrl ?? `http://127.0.0.1:${this.ctx.config.storageGatewayPort ?? 8081}`,
			host: storageGatewayHost(row.id),
			accessKeyId: row.rootAccessKey,
			secretAccessKey: this.ctx.secrets.open(row.orgId, row.rootSecret),
			region: STORAGE_REGION,
			fetch: this.ctx.config.storageFetch,
		});
	}

	private bucket(row: StorageRow, name: string): BucketRow {
		const bucket = this.ctx.db
			.select()
			.from(storageBuckets)
			.where(and(eq(storageBuckets.storageId, row.id), eq(storageBuckets.name, name)))
			.get();
		if (!bucket) throw new NotFoundError(`Bucket "${name}"`);
		return bucket;
	}

	private writable(bucket: BucketRow): void {
		if (bucket.deleteRequestedAt)
			throw new ConflictError(
				`Bucket "${bucket.name}" is being deleted. Re-create it to cancel the delete before changing objects.`,
			);
	}

	private limit(): number {
		return this.ctx.config.storageObjectMaxBytes ?? 104_857_600;
	}

	/** Largest single upload accepted through the control plane. */
	get maxUploadBytes(): number {
		return this.limit();
	}

	// ---------------------------------------------------------------- reads

	async list(
		principal: Principal,
		name: string,
		input: { bucket: string; prefix?: string; delimiter?: string; token?: string; limit?: number },
	): Promise<StorageObjectList> {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:read', row);
		this.bucket(row, input.bucket);
		return this.client(row).listObjects(input.bucket, {
			prefix: input.prefix ?? '',
			delimiter: input.delimiter ?? '/',
			token: input.token,
			maxKeys: input.limit,
		});
	}

	async stat(principal: Principal, name: string, bucket: string, key: string): Promise<StorageObjectStat> {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:read', row);
		this.bucket(row, bucket);
		const safeKey = storageObjectKeySchema.parse(key);
		const head = await this.client(row).headObject(bucket, safeKey);
		return {
			key: safeKey,
			sizeBytes: head.sizeBytes,
			etag: head.etag,
			lastModified: head.lastModified,
			storageClass: null,
			contentType: head.contentType,
		};
	}

	/** Raw object response; the REST layer streams it and sets the download headers. */
	async download(
		principal: Principal,
		name: string,
		bucket: string,
		key: string,
		range?: string | null,
	): Promise<{ response: Response; key: string; contentType: string | null; etag: string | null }> {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:read', row);
		this.bucket(row, bucket);
		const safeKey = storageObjectKeySchema.parse(key);
		// Only a single, well-formed byte range is forwarded; anything else gets the whole object.
		const safeRange = range && /^bytes=(\d+-\d*|-\d+)$/.test(range.trim()) ? range.trim() : undefined;
		const response = await this.client(row).getObject(bucket, safeKey, safeRange);
		return {
			response,
			key: safeKey,
			contentType: response.headers.get('content-type'),
			etag: response.headers.get('etag')?.replace(/^"|"$/g, '') ?? null,
		};
	}

	/**
	 * Objects of one instance for the platform's own work (AI jobs and upload rules, docs/AI.md §9.4).
	 * No permission check here: whoever queues the work has checked the person who asked for it.
	 */
	platformAccess(storageId: string) {
		const row = this.ctx.storage.byId(storageId);
		if (!row) throw new NotFoundError('The storage instance');
		const client = this.client(row);
		const put = async (bucket: string, key: string, body: Uint8Array, contentType: string) => {
			this.writable(this.bucket(row, bucket));
			this.ctx.quota.assertCanCreateObject(row.orgId, null, 1, body.byteLength);
			await client.putObject(bucket, storageObjectKeySchema.parse(key), body, contentType);
		};
		return {
			read: async (bucket: string, key: string, maxBytes: number) => {
				const response = await client.getObject(bucket, key);
				const size = Number(response.headers.get('content-length') ?? 0);
				if (size > maxBytes) {
					await response.body?.cancel();
					throw new CoreError('payload_too_large', `"${key}" is larger than ${formatLimit(maxBytes)}.`, 413);
				}
				return {
					bytes: new Uint8Array(await response.arrayBuffer()),
					mime: response.headers.get('content-type') ?? 'application/octet-stream',
					etag: response.headers.get('etag')?.replace(/^(W\/)?"|"$/g, '') ?? null,
				};
			},
			write: put,
			tag: (bucket: string, key: string, tags: Record<string, string>) => client.putObjectTags(bucket, key, tags),
			/** Copy, then delete the original; a source that changed since `etag` stays where it is. */
			move: async (bucket: string, from: string, to: string, etag?: string | null) => {
				this.writable(this.bucket(row, bucket));
				await client.copyObject(bucket, from, storageObjectKeySchema.parse(to), etag);
				const result = await client.deleteObjects(bucket, [from]);
				if (result.errors.length > 0)
					throw new CoreError('delete_failed', `"${from}" was copied but not removed: ${result.errors[0]!.message}`, 502);
			},
		};
	}

	// ---------------------------------------------------------------- mutations

	async upload(
		principal: Principal,
		name: string,
		bucket: string,
		key: string,
		body: Uint8Array,
		contentType?: string | null,
	): Promise<StorageObjectStat> {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:update', row);
		const bucketRow = this.bucket(row, bucket);
		this.writable(bucketRow);
		const safeKey = storageObjectKeySchema.parse(key);
		const max = this.limit();
		if (body.byteLength > max)
			throw new CoreError(
				'payload_too_large',
				`Objects uploaded through the control plane are limited to ${formatLimit(max)}; use a presigned upload for larger files.`,
				413,
			);
		this.ctx.quota.assertCanCreateObject(row.orgId, null, 1, body.byteLength);
		const result = await this.client(row).putObject(
			bucket,
			safeKey,
			body,
			contentType || 'application/octet-stream',
		);
		this.ctx.audit.record({
			principal,
			action: 'storage.object.upload',
			resource: 'storage',
			resourceId: row.id,
			args: { name, bucket, key: safeKey, bytes: body.byteLength },
			result: 'ok',
		});
		return {
			key: safeKey,
			sizeBytes: body.byteLength,
			etag: result.etag,
			lastModified: new Date(this.ctx.now()).toISOString(),
			storageClass: null,
			contentType: contentType || 'application/octet-stream',
		};
	}

	async remove(principal: Principal, name: string, bucket: string, input: StorageObjectDelete): Promise<{ deleted: string[]; errors: Array<{ key: string; code: string; message: string }> }> {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:update', row);
		const bucketRow = this.bucket(row, bucket);
		this.writable(bucketRow);
		const keys = input.keys.map((key) => storageObjectKeySchema.parse(key));
		const result = await this.client(row).deleteObjects(bucket, keys);
		this.ctx.audit.record({
			principal,
			action: 'storage.object.delete',
			resource: 'storage',
			resourceId: row.id,
			args: { name, bucket, keys, deleted: result.deleted.length, failed: result.errors.length },
			result: 'ok',
		});
		return result;
	}

	/** Create a folder marker (a zero-byte object whose key ends in `/`). */
	async folder(principal: Principal, name: string, bucket: string, rawPrefix: string): Promise<{ prefix: string }> {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:update', row);
		const bucketRow = this.bucket(row, bucket);
		this.writable(bucketRow);
		const { prefix } = storageFolderSchema.parse({ prefix: rawPrefix });
		this.ctx.quota.assertCanCreateObject(row.orgId, null, 1, 0);
		await this.client(row).putObject(bucket, prefix, new Uint8Array(), 'application/x-directory');
		this.ctx.audit.record({
			principal,
			action: 'storage.object.folder',
			resource: 'storage',
			resourceId: row.id,
			args: { name, bucket, prefix },
			result: 'ok',
		});
		return { prefix };
	}

	/** Presigned browser URL; only public instances have a reachable endpoint (D64). */
	async presign(principal: Principal, name: string, bucket: string, input: StoragePresign): Promise<{ url: string; method: 'GET' | 'PUT'; expiresIn: number }> {
		// A PUT URL is signed with the root key and lets its holder write: it needs write permission.
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(
			principal,
			input.method === 'PUT' ? 'storage:update' : 'storage:read',
			row,
		);
		this.bucket(row, bucket);
		if (!row.public || !row.publicHost)
			throw new ConflictError(
				'Presigned URLs need a public instance. Private instances are only reachable through the control-plane download, or attach the instance to an app.',
			);
		const url = await presignPublicUrl({
			endpoint: `https://${row.publicHost}`,
			bucket,
			key: input.key,
			method: input.method,
			expiresIn: input.expiresIn,
			accessKeyId: row.rootAccessKey,
			secretAccessKey: this.ctx.secrets.open(row.orgId, row.rootSecret),
		});
		return { url, method: input.method, expiresIn: input.expiresIn };
	}

	// ---------------------------------------------------------------- direct uploads (D415)

	/** Direct uploads go browser → the instance's public host, so they need a public instance. */
	private directTarget(principal: Principal, name: string, bucket: string): { row: StorageRow; bucketRow: BucketRow; host: string } {
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(principal, 'storage:update', row);
		const bucketRow = this.bucket(row, bucket);
		this.writable(bucketRow);
		if (!row.public || !row.publicHost)
			throw new ConflictError(
				`Files over ${formatLimit(this.limit())} upload straight to the store, which needs a public instance. Make the instance public, or use the CLI.`,
			);
		return { row, bucketRow, host: row.publicHost };
	}

	private signPublic(row: StorageRow, host: string, bucket: string, key: string, expiresIn: number, query?: Record<string, string>): Promise<string> {
		return presignPublicUrl({
			endpoint: `https://${host}`,
			bucket,
			key,
			method: 'PUT',
			expiresIn,
			accessKeyId: row.rootAccessKey,
			secretAccessKey: this.ctx.secrets.open(row.orgId, row.rootSecret),
			...(query ? { query } : {}),
		});
	}

	/**
	 * Plan an upload too large for the control plane: one presigned PUT up to 100 MiB, else a
	 * multipart upload whose part URLs the browser asks for in batches. The quota is checked for
	 * the whole size up front. `corsReady` says whether the bucket's CORS rules let the dashboard's
	 * origin PUT; without that the browser cannot reach the store.
	 */
	async directUpload(principal: Principal, name: string, bucket: string, raw: unknown): Promise<StorageDirectUploadPlan> {
		const input = storageDirectUploadSchema.parse(raw);
		const { row, bucketRow, host } = this.directTarget(principal, name, bucket);
		this.ctx.quota.assertCanCreateObject(row.orgId, null, 1, input.sizeBytes);
		const corsReady = input.origin ? corsAllowsBrowserPut(parseJson<BucketCorsRule[]>(bucketRow.corsJson, []), input.origin) : true;
		const expiresIn = 3600;
		this.ctx.audit.record({
			principal,
			action: 'storage.object.direct-upload',
			resource: 'storage',
			resourceId: row.id,
			args: { name, bucket, key: input.key, bytes: input.sizeBytes },
			result: 'ok',
		});
		if (input.sizeBytes <= STORAGE_SINGLE_PUT_MAX_BYTES)
			return { mode: 'single', url: await this.signPublic(row, host, bucket, input.key, expiresIn), expiresIn, corsReady };
		const uploadId = await this.client(row).createMultipartUpload(bucket, input.key, input.contentType || 'application/octet-stream');
		const partSize = storageMultipartPartSize(input.sizeBytes);
		return { mode: 'multipart', uploadId, partSize, partCount: storageMultipartPartCount(input.sizeBytes, partSize), expiresIn, corsReady };
	}

	/** Presigned URLs for a batch of a multipart upload's parts. */
	async multipartParts(principal: Principal, name: string, bucket: string, raw: unknown): Promise<{ parts: Array<{ partNumber: number; url: string }>; expiresIn: number }> {
		const input = storageMultipartPartsSchema.parse(raw);
		const { row, host } = this.directTarget(principal, name, bucket);
		const expiresIn = 3600;
		const parts = await Promise.all(
			input.partNumbers.map(async (partNumber) => ({
				partNumber,
				url: await this.signPublic(row, host, bucket, input.key, expiresIn, { partNumber: String(partNumber), uploadId: input.uploadId }),
			})),
		);
		return { parts, expiresIn };
	}

	/**
	 * Finish a multipart upload. The store's own part list supplies the ETags (ListParts), so the
	 * browser never needs to read a response header the bucket's CORS rules may not expose.
	 */
	async multipartComplete(principal: Principal, name: string, bucket: string, raw: unknown): Promise<{ key: string; etag: string | null; parts: number }> {
		const input = storageMultipartFinishSchema.parse(raw);
		const { row } = this.directTarget(principal, name, bucket);
		const client = this.client(row);
		const parts = await client.listParts(bucket, input.key, input.uploadId);
		if (input.partCount !== undefined && parts.length !== input.partCount)
			throw new ConflictError(`The store has ${parts.length} of ${input.partCount} parts; upload the missing parts before completing.`);
		if (parts.length === 0) throw new ConflictError('No parts were uploaded.');
		const result = await client.completeMultipartUpload(bucket, input.key, input.uploadId, parts);
		this.ctx.audit.record({
			principal,
			action: 'storage.object.upload',
			resource: 'storage',
			resourceId: row.id,
			args: { name, bucket, key: input.key, bytes: parts.reduce((sum, part) => sum + part.sizeBytes, 0), parts: parts.length },
			result: 'ok',
		});
		return { key: input.key, etag: result.etag, parts: parts.length };
	}

	/** Abandon a multipart upload so its parts stop taking space. */
	async multipartAbort(principal: Principal, name: string, bucket: string, raw: unknown): Promise<void> {
		const input = storageMultipartFinishSchema.parse(raw);
		const { row } = this.directTarget(principal, name, bucket);
		await this.client(row).abortMultipartUpload(bucket, input.key, input.uploadId);
	}

	/**
	 * Mint a share link. The URL carries a signature (public S3) or an opaque platform token
	 * (private, or when a download limit has to be counted); neither ever carries a key.
	 */
	async share(
		principal: Principal,
		name: string,
		bucket: string,
		input: StorageShareLinkRequest,
	): Promise<StorageShareLink> {
		if (!featureEnabled(this.ctx.config, 'OBJECT_BROWSER'))
			throw new CoreError('feature_disabled', 'Share links need the OBJECT_BROWSER feature.', 403);
		if (input.method === 'PUT' && input.maxDownloads !== undefined)
			throw new CoreError('validation', 'A download limit only applies to GET links.', 422);
		const row = this.ctx.storage.requireRow(principal, name);
		this.ctx.storage.requireStoragePermission(
			principal,
			input.method === 'PUT' ? 'storage:update' : 'storage:read',
			row,
		);
		this.bucket(row, bucket);
		const now = this.ctx.now();
		const expiresAt = now + input.expiresIn * 1000;
		const token = randomToken(32);
		const direct = Boolean(row.public && row.publicHost && input.maxDownloads === undefined);
		let url: string;
		if (direct) {
			url = await presignPublicUrl({
				endpoint: `https://${row.publicHost}`,
				bucket,
				key: input.key,
				method: input.method,
				expiresIn: input.expiresIn,
				accessKeyId: row.rootAccessKey,
				secretAccessKey: this.ctx.secrets.open(row.orgId, row.rootSecret),
			});
		} else {
			url = `${this.ctx.config.platformOrigin}/share/storage/${token}`;
		}
		this.ctx.db
			.insert(storageShareLinks)
			.values({
				id: newId('ssl_'),
				orgId: row.orgId,
				storageId: row.id,
				bucket,
				key: input.key,
				method: input.method,
				tokenHash: sha256Hex(token),
				expiresAt,
				maxDownloads: input.maxDownloads ?? null,
				createdBy: principal.userId,
				createdAt: now,
			})
			.run();
		this.ctx.audit.record({
			principal,
			action: 'storage.share.create',
			resource: 'storage',
			resourceId: row.id,
			args: {
				name,
				bucket,
				key: input.key,
				method: input.method,
				expiresIn: input.expiresIn,
				maxDownloads: input.maxDownloads ?? null,
				direct,
			},
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
		return {
			url,
			method: input.method,
			expiresIn: input.expiresIn,
			expiresAt: new Date(expiresAt).toISOString(),
			maxDownloads: input.maxDownloads ?? null,
			direct,
		};
	}

	private releaseShareDownload(linkId: string): void {
		this.ctx.sqlite.run('UPDATE storage_share_links SET downloads = downloads - 1 WHERE id = ? AND downloads > 0', [
			linkId,
		]);
	}

	/**
	 * Redeem a platform share token. Only GET and PUT are proxied, only to the signed key/bucket,
	 * and GET download limits are enforced atomically before the object is read. No key crosses
	 * this boundary.
	 */
	async redeem(token: string, request: Request): Promise<Response> {
		const method = request.method;
		if (method !== 'GET' && method !== 'PUT')
			throw new CoreError('method_not_allowed', 'Share links support GET and PUT only.', 405);
		const link = this.ctx.db
			.select()
			.from(storageShareLinks)
			.where(eq(storageShareLinks.tokenHash, sha256Hex(token)))
			.get();
		if (!link) throw new NotFoundError('Share link');
		if (link.revokedAt || link.expiresAt <= this.ctx.now())
			throw new CoreError('share_expired', 'This share link has expired or was revoked.', 410);
		if (link.method !== method)
			throw new CoreError('method_not_allowed', `This share link is for ${link.method} requests only.`, 405);
		const row = this.ctx.db
			.select()
			.from(storageInstances)
			.where(eq(storageInstances.id, link.storageId))
			.get();
		if (!row || row.deletedAt) throw new NotFoundError('Share link storage');
		const bucket = this.ctx.db
			.select()
			.from(storageBuckets)
			.where(and(eq(storageBuckets.storageId, row.id), eq(storageBuckets.name, link.bucket)))
			.get();
		if (!bucket || bucket.deleteRequestedAt) throw new NotFoundError('Share link bucket');
		const client = this.client(row);
		if (method === 'GET') {
			// Reserve the download slot only once the object is about to be fetched, and give it back
			// when the fetch fails, so a one-time link is not spent on an error the recipient never got a file for.
			const counted = link.maxDownloads !== null;
			if (counted) {
				const result = this.ctx.sqlite.run(
					'UPDATE storage_share_links SET downloads = downloads + 1 WHERE id = ? AND downloads < max_downloads',
					[link.id],
				);
				if (result.changes === 0)
					throw new CoreError('share_limit', 'This share link reached its download limit.', 410);
			}
			let response: Response;
			try {
				response = await client.getObject(link.bucket, link.key);
			} catch (error) {
				if (counted) this.releaseShareDownload(link.id);
				throw error;
			}
			if (!response.ok && counted) this.releaseShareDownload(link.id);
			return new Response(response.body, { status: response.status, headers: shareDownloadHeaders(link.key, response.headers) });
		}
		const declared = Number(request.headers.get('content-length') ?? '');
		const max = this.limit();
		if (Number.isFinite(declared) && declared > max)
			throw new CoreError('payload_too_large', `Share uploads are limited to ${formatLimit(max)}.`, 413);
		const body = new Uint8Array(await request.arrayBuffer());
		if (body.byteLength > max)
			throw new CoreError('payload_too_large', `Share uploads are limited to ${formatLimit(max)}.`, 413);
		const result = await client.putObject(
			link.bucket,
			link.key,
			body,
			request.headers.get('content-type') || 'application/octet-stream',
		);
		return new Response(JSON.stringify({ key: link.key, etag: result.etag, sizeBytes: body.byteLength }), {
			status: 200,
			headers: { 'content-type': 'application/json; charset=utf-8' },
		});
	}
}
