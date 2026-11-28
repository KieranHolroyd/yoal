import { readFileSync } from 'node:fs';
import { parsePlatformObjectStoreKind, type PlatformObjectStoreKind } from '@yoal/contracts';
import { LocalObjectStore, R2ObjectStore, type ObjectStore } from './object-store.ts';
import { createObjectStore } from './object-store-factory.ts';

/**
 * The platform object store described by a `yoal.env` map (docs/OPS.md §2; HA-PLAN W3). The
 * control plane builds its store from the same keys (apps/control-plane/src/lib/server/core.ts);
 * `yoal-platform-config` builds one from a *proposed* env to test it, and copy objects into it,
 * before switching the running control plane to it. Throws with the missing key's name.
 */
export function platformObjectStoreFromEnv(
	env: Record<string, string | undefined>,
	local: { dataDir: string; platformOrigin: string; objectStoreSecret: string },
	readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): { kind: PlatformObjectStoreKind; store: ObjectStore } {
	const kind = parsePlatformObjectStoreKind(env.YOAL_OBJECT_STORE);
	if (!kind) throw new Error('YOAL_OBJECT_STORE must be one of local, r2, azure or gcs.');
	const required = (key: string): string => {
		const value = env[key]?.trim();
		if (!value) throw new Error(`YOAL_OBJECT_STORE=${kind} needs ${key}.`);
		return value;
	};
	switch (kind) {
		case 'local':
			return { kind, store: new LocalObjectStore(`${local.dataDir}/objects`, local.platformOrigin, local.objectStoreSecret) };
		case 'r2':
			return {
				kind,
				store: new R2ObjectStore({
					accountId: env.R2_ENDPOINT ? (env.R2_ACCOUNT_ID ?? '') : required('R2_ACCOUNT_ID'),
					bucket: required('R2_BUCKET'),
					accessKeyId: required('R2_ACCESS_KEY_ID'),
					secretAccessKey: required('R2_SECRET_ACCESS_KEY'),
					region: env.R2_REGION || 'auto',
					forcePathStyle: env.R2_PATH_STYLE === undefined ? undefined : env.R2_PATH_STYLE !== '0',
					endpoint: env.R2_ENDPOINT || undefined,
				}),
			};
		case 'azure': {
			const accountKey = env.YOAL_AZURE_ACCOUNT_KEY?.trim();
			const sasToken = env.YOAL_AZURE_SAS_TOKEN?.trim();
			if (!accountKey && !sasToken) throw new Error('YOAL_OBJECT_STORE=azure needs YOAL_AZURE_ACCOUNT_KEY or YOAL_AZURE_SAS_TOKEN.');
			return {
				kind,
				store: createObjectStore(
					{
						kind: 'azure',
						account: required('YOAL_AZURE_ACCOUNT'),
						container: required('YOAL_AZURE_CONTAINER'),
						endpoint: env.YOAL_AZURE_ENDPOINT || null,
						pathPrefix: '',
						immutability: null,
					},
					accountKey ? { kind: 'azure', accountKey } : { kind: 'azure', sasToken: sasToken! },
				),
			};
		}
		case 'gcs':
			return {
				kind,
				store: createObjectStore(
					{ kind: 'gcs', bucket: required('YOAL_GCS_BUCKET'), endpoint: env.YOAL_GCS_ENDPOINT || null, pathPrefix: '', immutability: null },
					{ kind: 'gcs', serviceAccountJson: readFile(required('YOAL_GCS_CREDENTIALS_FILE')) },
				),
			};
	}
	throw new Error(`unknown platform object store ${String(kind)}`);
}

export interface ObjectCopyReport {
	copied: number;
	skipped: number;
	bytes: number;
	/** Objects that could not be copied (the first 50 are listed in `failed`). */
	failedCount: number;
	failed: Array<{ key: string; error: string }>;
}

/**
 * Copy every object of `from` into `to`, streaming. An object `to` already has at the same size is
 * skipped, so a second run only copies what the first missed. Never deletes anything in either
 * store: the old store stays as it was, the way back if the switch is undone.
 */
export async function copyObjects(
	from: ObjectStore,
	to: ObjectStore,
	options: { prefix?: string; onProgress?: (report: ObjectCopyReport) => void } = {},
): Promise<ObjectCopyReport> {
	if (!from.list) throw new Error(`the ${from.kind} store cannot list its objects`);
	const report: ObjectCopyReport = { copied: 0, skipped: 0, bytes: 0, failedCount: 0, failed: [] };
	for await (const object of from.list(options.prefix ?? '')) {
		try {
			const existing = to.size ? await to.size(object.key) : null;
			if (existing !== null && existing === object.size) {
				report.skipped += 1;
				continue;
			}
			const source = await from.getStream(object.key);
			await to.putStream(object.key, source.body, undefined, source.size ?? object.size);
			report.copied += 1;
			report.bytes += object.size;
		} catch (error) {
			report.failedCount += 1;
			if (report.failed.length < 50) report.failed.push({ key: object.key, error: error instanceof Error ? error.message : String(error) });
		}
		if ((report.copied + report.skipped) % 200 === 0) options.onProgress?.(report);
	}
	return report;
}
