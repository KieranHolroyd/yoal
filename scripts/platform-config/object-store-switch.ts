#!/usr/bin/env bun
/**
 * Test a proposed platform object store and copy the current store's objects into it
 * (yoal-platform-config `object-store`, docs/OPS.md §4.3). Run by the root helper, never by a
 * person: `bun object-store-switch.ts <job.json>`, where the job file (root-only, deleted by the
 * helper) holds `{ current, next, copy, local }` (two env maps and where the local store lives).
 *
 * Prints progress lines to stderr and one JSON result on the last line of stdout:
 * `{ ok, kind, test, copy?, error? }`. Exit 0 whenever it got as far as a result.
 */
import { readFileSync } from 'node:fs';
import { copyObjects, platformObjectStoreFromEnv, type ObjectCopyReport } from '../../packages/core/src/platform-object-store.ts';
import type { ObjectStoreTestResult } from '../../packages/core/src/object-store.ts';

interface Job {
	current: Record<string, string>;
	next: Record<string, string>;
	copy: boolean;
	local: { dataDir: string; platformOrigin: string; objectStoreSecret: string };
}

export interface SwitchResult {
	ok: boolean;
	kind: string;
	test: Pick<ObjectStoreTestResult, 'ok' | 'checks' | 'conditionalWrites' | 'conditionalDetail' | 'latencyMs' | 'error'> | null;
	copy?: ObjectCopyReport;
	error?: string;
}

async function main(): Promise<SwitchResult> {
	const job = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Job;
	let kind = job.next.YOAL_OBJECT_STORE ?? 'local';
	try {
		const next = platformObjectStoreFromEnv(job.next, job.local);
		kind = next.kind;
		const tested = next.store.testConnection ? await next.store.testConnection() : null;
		const test = tested
			? {
					ok: tested.ok,
					checks: tested.checks,
					conditionalWrites: tested.conditionalWrites,
					conditionalDetail: tested.conditionalDetail,
					latencyMs: tested.latencyMs,
					error: tested.error,
				}
			: null;
		if (test && !test.ok) return { ok: false, kind, test, error: `the new store failed its check: ${test.error ?? 'unknown error'}` };
		if (!job.copy) return { ok: true, kind, test };
		const current = platformObjectStoreFromEnv(job.current, job.local);
		process.stderr.write(`copying objects from the ${current.kind} store\n`);
		const copy = await copyObjects(current.store, next.store, {
			onProgress: (report) => process.stderr.write(`copied ${report.copied}, skipped ${report.skipped}, ${report.bytes} bytes\n`),
		});
		if (copy.failedCount > 0)
			return {
				ok: false,
				kind,
				test,
				copy,
				error: `${copy.failedCount} object(s) could not be copied (first: ${copy.failed[0]?.key}: ${copy.failed[0]?.error})`,
			};
		return { ok: true, kind, test, copy };
	} catch (error) {
		return { ok: false, kind, test: null, error: error instanceof Error ? error.message : String(error) };
	}
}

if (import.meta.main) {
	const result = await main();
	process.stdout.write(`${JSON.stringify(result)}\n`);
}
