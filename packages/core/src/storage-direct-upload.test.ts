import { describe, expect, test } from 'bun:test';
import {
	STORAGE_MULTIPART_MIN_PART_BYTES,
	corsAllowsBrowserPut,
	storageMultipartPartCount,
	storageMultipartPartSize,
} from '@yoal/contracts';
import { S3Client, presignPublicUrl } from './storage-s3.ts';

describe('direct uploads (D415)', () => {
	test('part size is 16 MiB, growing to keep within 10 000 parts', () => {
		expect(storageMultipartPartSize(200 * 1024 * 1024)).toBe(STORAGE_MULTIPART_MIN_PART_BYTES);
		const huge = 1024 ** 4; // 1 TiB
		const size = storageMultipartPartSize(huge);
		expect(size % (1024 * 1024)).toBe(0);
		expect(storageMultipartPartCount(huge, size)).toBeLessThanOrEqual(10_000);
		expect(storageMultipartPartCount(0, size)).toBe(1);
	});

	test('CORS readiness needs a PUT rule for the origin or *', () => {
		const rule = (origin: string[], method: Array<'GET' | 'PUT'>) => ({ origin, method, header: [], expose: [] });
		expect(corsAllowsBrowserPut([], 'https://control.test')).toBe(false);
		expect(corsAllowsBrowserPut([rule(['https://control.test'], ['GET'])], 'https://control.test')).toBe(false);
		expect(corsAllowsBrowserPut([rule(['https://control.test'], ['PUT'])], 'https://control.test')).toBe(true);
		expect(corsAllowsBrowserPut([rule(['*'], ['GET', 'PUT'])], 'https://control.test')).toBe(true);
	});

	test('presigned part URLs sign the part number and upload id', async () => {
		const url = new URL(
			await presignPublicUrl({
				endpoint: 'https://s3.example.test',
				bucket: 'b',
				key: 'big/file.bin',
				method: 'PUT',
				expiresIn: 600,
				accessKeyId: 'AK',
				secretAccessKey: 'SK',
				query: { partNumber: '3', uploadId: 'up-1' },
			}),
		);
		expect(url.pathname).toBe('/b/big/file.bin');
		expect(url.searchParams.get('partNumber')).toBe('3');
		expect(url.searchParams.get('uploadId')).toBe('up-1');
		expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
	});

	test('create, list (across pages), complete and abort a multipart upload', async () => {
		const calls: Array<{ method: string; url: string; body?: string }> = [];
		const fake = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = String(input);
			const method = init?.method ?? 'GET';
			const body = init?.body ? new TextDecoder().decode(init.body as ArrayBuffer) : undefined;
			calls.push({ method, url, ...(body ? { body } : {}) });
			const query = new URL(url).searchParams;
			if (method === 'POST' && query.has('uploads'))
				return new Response('<InitiateMultipartUploadResult><UploadId>up-1</UploadId></InitiateMultipartUploadResult>');
			if (method === 'GET' && query.get('uploadId') === 'up-1')
				return query.get('part-number-marker') === '1'
					? new Response('<ListPartsResult><IsTruncated>false</IsTruncated><Part><PartNumber>2</PartNumber><ETag>&quot;b&quot;</ETag><Size>5</Size></Part></ListPartsResult>')
					: new Response('<ListPartsResult><IsTruncated>true</IsTruncated><NextPartNumberMarker>1</NextPartNumberMarker><Part><PartNumber>1</PartNumber><ETag>&quot;a&quot;</ETag><Size>16</Size></Part></ListPartsResult>');
			if (method === 'POST' && query.get('uploadId') === 'up-1')
				return new Response('<CompleteMultipartUploadResult><ETag>&quot;abc-2&quot;</ETag></CompleteMultipartUploadResult>');
			if (method === 'DELETE') return new Response(null, { status: 404 });
			return new Response('<Error><Code>Unexpected</Code></Error>', { status: 500 });
		}) as typeof fetch;
		const client = new S3Client({ endpoint: 'http://127.0.0.1:8081', host: 's3-x.storage.internal', accessKeyId: 'AK', secretAccessKey: 'SK', fetch: fake });
		expect(await client.createMultipartUpload('b', 'k.bin')).toBe('up-1');
		const parts = await client.listParts('b', 'k.bin', 'up-1');
		expect(parts).toEqual([
			{ partNumber: 1, etag: '"a"', sizeBytes: 16 },
			{ partNumber: 2, etag: '"b"', sizeBytes: 5 },
		]);
		expect((await client.completeMultipartUpload('b', 'k.bin', 'up-1', parts)).etag).toBe('abc-2');
		const complete = calls.find((call) => call.method === 'POST' && call.body?.includes('CompleteMultipartUpload'))!;
		expect(complete.body).toContain('<Part><PartNumber>1</PartNumber><ETag>&quot;a&quot;</ETag></Part>');
		// Aborting an upload that is already gone is not an error.
		await client.abortMultipartUpload('b', 'k.bin', 'up-1');
	});

	test('a 200 complete with an <Error> body fails', async () => {
		const fake = (async () => new Response('<Error><Code>InvalidPart</Code><Message>bad part</Message></Error>')) as unknown as typeof fetch;
		const client = new S3Client({ endpoint: 'http://127.0.0.1:8081', host: 'h', accessKeyId: 'AK', secretAccessKey: 'SK', fetch: fake });
		await expect(client.completeMultipartUpload('b', 'k', 'u', [{ partNumber: 1, etag: '"a"' }])).rejects.toThrow('InvalidPart');
	});
});
