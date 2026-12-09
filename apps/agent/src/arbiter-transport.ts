/**
 * Node-side S3 conditional-write arbiter transport for W11 database member self-fencing and
 * autonomous promotion (docs/HA-PLANES.md H31, W11-SPEC §3).
 *
 * Credentials arrive only through the node-authenticated `GET /api/agent/ha/arbiter` activation
 * endpoint and are cached mode 0600 under `<dataDir>/arbiter-activation.json` so a rebooted or
 * partitioned node keeps functioning when the control plane is offline.
 *
 * Every lease expiry decision uses the store's HTTP `Date` header (`arbiterNow`), never the local
 * wall clock (W9-SPEC assumption 2). Weak ETags or missing `Date` headers fail closed.
 */
import { AwsClient } from 'aws4fetch';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
	arbiterActivationSchema,
	databaseLeaseSchema,
	type ArbiterActivation,
	type DatabaseLease,
} from '@yoal/contracts';
import type { MemberLeaseArbiter, MemberLeaseRecord } from './database-member.ts';

const ARBITER_TIMEOUT_MS = 5_000;
const REFRESH_INTERVAL_MS = 30 * 60_000;
const RETRY_INTERVAL_MS = 60_000;

function strongEtag(raw: string | null): string | null {
	if (!raw) return null;
	const trimmed = raw.trim();
	if (!trimmed || trimmed.startsWith('W/') || trimmed.startsWith('w/')) return null;
	return trimmed;
}

function serverDateMs(response: Response): number {
	const header = response.headers.get('date');
	if (!header) throw new Error('Arbiter response omitted HTTP Date header (cannot trust local clock)');
	const parsed = Date.parse(header);
	if (!Number.isFinite(parsed)) throw new Error(`Arbiter HTTP Date header is not parseable: ${header}`);
	return parsed;
}

export function arbiterObjectUrl(
	config: Extract<ArbiterActivation, { enabled: true }>,
	databaseId: string,
): string {
	if (!/^[a-z0-9_]{1,64}$/i.test(databaseId)) {
		throw new Error('A database id has letters, digits and underscores only.');
	}
	const key = `${config.prefix.replace(/\/+$/, '')}/${databaseId}.json`;
	const base = config.endpoint.replace(/\/+$/, '');
	if (config.pathStyle) {
		return `${base}/${encodeURIComponent(config.bucket)}/${key}`;
	}
	const parsed = new URL(base);
	parsed.hostname = `${config.bucket}.${parsed.hostname}`;
	parsed.pathname = `/${key}`;
	return parsed.toString();
}

export class S3MemberLeaseArbiter implements MemberLeaseArbiter {
	private readonly aws: AwsClient;
	private readonly fetchImpl: typeof globalThis.fetch;

	constructor(
		private readonly config: Extract<ArbiterActivation, { enabled: true }>,
		fetchImpl: typeof globalThis.fetch = globalThis.fetch,
	) {
		this.aws = new AwsClient({
			accessKeyId: config.accessKeyId,
			secretAccessKey: config.secretAccessKey,
			region: config.region,
			service: 's3',
		});
		this.fetchImpl = fetchImpl;
	}

	ready(): boolean {
		return true;
	}

	async read(databaseId: string): Promise<MemberLeaseRecord | null> {
		const url = arbiterObjectUrl(this.config, databaseId);
		const signed = await this.aws.sign(url, { method: 'GET' });
		const response = await this.fetchImpl(signed, {
			signal: AbortSignal.timeout(ARBITER_TIMEOUT_MS),
		});
		if (response.status === 404) return null;
		if (response.status !== 200) {
			throw new Error(`Arbiter GET ${databaseId} answered ${response.status}`);
		}
		const etag = strongEtag(response.headers.get('etag'));
		if (!etag) throw new Error('Arbiter GET returned no strong ETag');
		const arbiterNow = serverDateMs(response);
		const body = await response.text();
		const lease = databaseLeaseSchema.parse(JSON.parse(body));
		return { lease, etag, arbiterNow };
	}

	async compareAndSwap(
		databaseId: string,
		expectedEtag: string | null,
		lease: DatabaseLease,
	): Promise<{ ok: boolean; arbiterNow: number }> {
		const url = arbiterObjectUrl(this.config, databaseId);
		const headers: Record<string, string> = {
			'content-type': 'application/json',
			...(expectedEtag === null ? { 'if-none-match': '*' } : { 'if-match': expectedEtag }),
		};
		// Note: custom fetchImpl injection is primarily for unit tests; AwsClient signs requests
		// via global fetch by default or via sign() + fetchImpl.
		const signed = await this.aws.sign(url, {
			method: 'PUT',
			headers,
			body: JSON.stringify(lease),
		});
		const response = await this.fetchImpl(signed, {
			signal: AbortSignal.timeout(ARBITER_TIMEOUT_MS),
		});
		const arbiterNow = serverDateMs(response);
		if (response.status === 200 || response.status === 201) {
			return { ok: true, arbiterNow };
		}
		if (response.status === 409 || response.status === 412) {
			return { ok: false, arbiterNow };
		}
		throw new Error(`Arbiter conditional PUT ${databaseId} answered ${response.status}`);
	}
}

/**
 * Dynamic arbiter wrapper that starts from the cached activation file on disk (mode 0600) and
 * refreshes from `GET /api/agent/ha/arbiter`. Reports `ready() === true` ONLY when valid arbiter
 * credentials are loaded AND the peer mTLS transport is ready (`peerReady()`).
 */
export class DynamicMemberLeaseArbiter implements MemberLeaseArbiter {
	private inner: S3MemberLeaseArbiter | null = null;
	private currentKey = '';
	private lastFetchAt = 0;
	private readonly cachePath: string;
	private readonly peerReady: () => boolean;
	private readonly log: (level: 'info' | 'warn', message: string) => void;

	constructor(options: {
		dataDir: string;
		peerReady: () => boolean;
		log?: (level: 'info' | 'warn', message: string) => void;
	}) {
		this.cachePath = join(options.dataDir, 'arbiter-activation.json');
		this.peerReady = options.peerReady;
		this.log = options.log ?? (() => undefined);
	}

	loadCached(): void {
		if (!existsSync(this.cachePath)) return;
		try {
			const raw = readFileSync(this.cachePath, 'utf8');
			const parsed = arbiterActivationSchema.safeParse(JSON.parse(raw));
			if (parsed.success) this.apply(parsed.data, false);
		} catch (error) {
			this.log('warn', `Could not load cached arbiter activation: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	async sync(
		requestFn: (path: string, init: RequestInit) => Promise<Response>,
		nodeToken: string,
		signal: AbortSignal,
	): Promise<void> {
		const now = Date.now();
		const interval = this.inner ? REFRESH_INTERVAL_MS : RETRY_INTERVAL_MS;
		if (this.lastFetchAt > 0 && now - this.lastFetchAt < interval) return;
		this.lastFetchAt = now;
		try {
			const response = await requestFn('/api/agent/ha/arbiter', {
				headers: {
					authorization: `Bearer ${nodeToken}`,
					accept: 'application/json',
				},
				signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
			});
			if (response.status === 404) return;
			if (!response.ok) return;
			const parsed = arbiterActivationSchema.safeParse(await response.json());
			if (!parsed.success) return;
			this.apply(parsed.data, true);
		} catch {
			// Offline control plane: keep the cached activation on disk.
		}
	}

	apply(activation: ArbiterActivation, persist: boolean): void {
		const key = JSON.stringify(activation);
		if (key === this.currentKey) return;
		this.currentKey = key;
		if (!activation.enabled) {
			this.inner = null;
			return;
		}
		this.inner = new S3MemberLeaseArbiter(activation);
		this.log('info', `Loaded direct S3 arbiter transport (${activation.bucket} @ ${activation.endpoint})`);
		if (persist) {
			try {
				mkdirSync(dirname(this.cachePath), { recursive: true, mode: 0o700 });
				const tmp = `${this.cachePath}.tmp.${process.pid}`;
				writeFileSync(tmp, JSON.stringify(activation), { mode: 0o600 });
				chmodSync(tmp, 0o600);
				renameSync(tmp, this.cachePath);
			} catch (error) {
				this.log('warn', `Could not cache arbiter activation: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	ready(): boolean {
		return this.inner !== null && this.peerReady();
	}

	async read(databaseId: string): Promise<MemberLeaseRecord | null> {
		if (!this.inner) throw new Error('Direct arbiter transport not configured');
		return this.inner.read(databaseId);
	}

	async compareAndSwap(
		databaseId: string,
		expectedEtag: string | null,
		lease: DatabaseLease,
	): Promise<{ ok: boolean; arbiterNow: number }> {
		if (!this.inner) throw new Error('Direct arbiter transport not configured');
		return this.inner.compareAndSwap(databaseId, expectedEtag, lease);
	}
}
