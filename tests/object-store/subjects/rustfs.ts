import { AwsClient } from 'aws4fetch';
import { S3ObjectStore } from '../../../packages/core/src/object-store.ts';
import type { ConformanceSubject } from '../../../packages/core/src/object-store/conformance.ts';
import { S3_ACCESS_KEY, S3_SECRET_KEY } from '../emulators.ts';

export const S3_BUCKET = 'yoal-conformance';
export const S3_LOCK_BUCKET = 'yoal-conformance-lock';

async function ensureBucket(endpoint: string, bucket: string, objectLock: boolean): Promise<void> {
	const client = new AwsClient({ accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY, service: 's3', region: 'us-east-1' });
	const response = await client.fetch(`${endpoint}/${bucket}`, {
		method: 'PUT',
		headers: objectLock ? { 'x-amz-bucket-object-lock-enabled': 'true' } : {},
	});
	const text = await response.text();
	if (!response.ok && !/BucketAlreadyOwnedByYou/.test(text)) throw new Error(`create bucket ${bucket}: ${response.status} ${text}`);
}

/** RustFS through the production `S3ObjectStore`, as an R2-style install configures it (path-style). */
export async function rustfsSubject(endpoint: string): Promise<ConformanceSubject> {
	await ensureBucket(endpoint, S3_BUCKET, false);
	await ensureBucket(endpoint, S3_LOCK_BUCKET, true);
	const open = (bucket: string, options: { prefix?: string; endpoint?: string; timeoutMs?: number } = {}) =>
		new S3ObjectStore({
			endpoint: options.endpoint ?? endpoint,
			bucket,
			region: 'us-east-1',
			forcePathStyle: true,
			prefix: options.prefix,
			accessKeyId: S3_ACCESS_KEY,
			secretAccessKey: S3_SECRET_KEY,
			timeoutMs: options.timeoutMs,
		});
	return {
		name: 'rustfs (s3)',
		open: (options) => open(S3_BUCKET, options),
		presign: true,
		immutable: { open: () => open(S3_LOCK_BUCKET, { prefix: 'conformance' }), expectObjectLock: true },
	};
}
