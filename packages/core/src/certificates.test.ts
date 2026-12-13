import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, type FeatureFlags, type Principal } from '@yoal/contracts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { buildPrincipal } from './orgs.ts';

/**
 * W7 shared certificates (HA-PLAN H20): one lease per host, relay routing, sealed custody,
 * fingerprint equality, BYO never renewed, and reissue when an ingress leaves.
 */

const root = mkdtempSync(join(tmpdir(), 'yoal-certificates-'));
// openssl stamps every pair with the real clock, so the fixture clock starts there too. A fixed
// date here made the renewal window drift: a 20-day pair stopped being due 10 days after that date.
const clockStart = Date.now();
let clock = clockStart;
let counter = 0;

interface Pair {
	certPem: string;
	keyPem: string;
	notAfter: number;
}

/** A self-signed pair for `names`, valid for `days` (openssl keeps the test free of fixtures). */
function makePair(names: string[], days = 400): Pair {
	const base = join(root, `pair-${counter++}`);
	const cert = `${base}.crt`;
	const key = `${base}.key`;
	const result = Bun.spawnSync({
		cmd: [
			'openssl',
			'req',
			'-x509',
			'-newkey',
			'ec',
			'-pkeyopt',
			'ec_paramgen_curve:prime256v1',
			'-nodes',
			'-keyout',
			key,
			'-out',
			cert,
			'-days',
			String(days),
			'-subj',
			`/CN=${names[0]}`,
			'-addext',
			`subjectAltName=${names.map((name) => `DNS:${name}`).join(',')}`,
		],
		stdout: 'pipe',
		stderr: 'pipe',
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString());
	return {
		certPem: readFileSync(cert, 'utf8'),
		keyPem: readFileSync(key, 'utf8'),
		notAfter: clock + days * 86_400_000,
	};
}

interface Fixture {
	core: Core;
	opened: ReturnType<typeof createDb>;
	dir: string;
	owner: Principal;
	nodes: Array<{ id: string; token: string }>;
	setClock(value: number): void;
	addIngress(name: string, address: string): { id: string; token: string };
}

function fixture(features: Partial<FeatureFlags> = {}): Fixture {
	const dir = mkdtempSync(join(root, 'core-'));
	const opened = createDb({ path: ':memory:' });
	let now = clockStart;
	const core = createCore({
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
			now: () => now,
			features: { ...DEFAULT_FEATURES, INGRESS_SET: true, SHARED_CERTIFICATES: true, ...features },
		},
	});
	const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
	const nodes: Array<{ id: string; token: string }> = [];
	const addIngress = (name: string, address: string) => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, name).token, name });
		// The first join would be the edge by compatibility; these are worker ingresses, which is the
		// fleet shape the ingress set adds. Written directly so the test does not need a real edge.
		opened.sqlite.run(
			"UPDATE nodes SET mode = 'worker', roles_json = '[\"ingress\"]', private_address = ?, network_mode = 'yoal' WHERE id = ?",
			[address, joined.nodeId],
		);
		core.nodes.heartbeat(joined.token, {
			nodeId: joined.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: 0,
			status: 'online',
			caddyOk: true,
			capabilities: ['ingress-set'],
			releases: [],
		});
		nodes.push({ id: joined.nodeId, token: joined.token });
		return { id: joined.nodeId, token: joined.token };
	};
	return {
		core,
		opened,
		dir,
		owner,
		nodes,
		setClock(value: number) {
			now = value;
		},
		addIngress,
	};
}

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('custody: sealed at rest, never in a view', () => {
	test('only the lease holder may upload, and only an ingress may fetch', () => {
		const f = fixture();
		const a = f.addIngress('a', '10.47.0.2');
		const b = f.addIngress('b', '10.47.0.3');
		const pair = makePair(['app.sites.test']);
		f.core.certificates.claimLease('app.sites.test', a.id);
		expect(() => f.core.certificates.ingest(b.id, { host: 'app.sites.test', certPem: pair.certPem, keyPem: pair.keyPem })).toThrow(
			'lease holder',
		);
		const worker = f.core.nodes.join({ token: f.core.nodes.createJoinToken(f.owner, 'w').token, name: 'w' });
		// A worker polls too; it gets nothing rather than an error on every poll.
		expect(f.core.certificates.distribute(worker.nodeId)).toEqual({
			generation: 0,
			fingerprint: null,
			certificates: [],
			relays: [],
		});
	});
});

describe('renewal retries', () => {
	test('a host with no certificate is retried in minutes, not hours, after a failed order', async () => {
		const f = fixture();
		f.addIngress('a', '10.47.0.2');
		const attempts: string[] = [];
		f.core.certificates.setIssuer({
			issue: async (host) => {
				attempts.push(host);
				throw new Error('cloudflare: failed to find zone sites.test.');
			},
		});
		expect(f.core.certificates.bootstrap()).toContain('*.sites.test');
		const first = await f.core.certificates.renewDue();
		expect(first.errors.map((error) => error.host)).toContain('*.sites.test');
		expect(attempts.filter((host) => host === '*.sites.test')).toHaveLength(1);

		// Inside the backoff: nothing is retried.
		f.setClock(clockStart + 9 * 60_000);
		expect((await f.core.certificates.renewDue()).skipped).toBe('cooldown');
		// Ten minutes later the order runs again; then twenty minutes after that.
		f.setClock(clockStart + 10 * 60_000);
		await f.core.certificates.renewDue();
		expect(attempts.filter((host) => host === '*.sites.test')).toHaveLength(2);
		f.setClock(clockStart + 25 * 60_000);
		expect((await f.core.certificates.renewDue()).skipped).toBe('retry_wait');
		f.setClock(clockStart + 30 * 60_000);
		await f.core.certificates.renewDue();
		expect(attempts.filter((host) => host === '*.sites.test')).toHaveLength(3);

		// Once the issuer works the host is issued and leaves the bootstrap set.
		f.core.certificates.setIssuer({
			issue: async (host) => {
				attempts.push(host);
				const pair = makePair([host]);
				return { certPem: pair.certPem, keyPem: pair.keyPem };
			},
		});
		f.setClock(clockStart + 70 * 60_000);
		const issued = await f.core.certificates.renewDue();
		expect(issued.renewed).toContain('*.sites.test');
	});

	test('a host that still has a valid certificate waits the full 6 h after a failed renewal', async () => {
		const f = fixture();
		const a = f.addIngress('a', '10.47.0.2');
		// A 20-day pair is inside the renewal window, so the sweep finds it due.
		const pair = makePair(['app.sites.test'], 20);
		f.core.certificates.claimLease('app.sites.test', a.id);
		f.core.certificates.ingest(a.id, { host: 'app.sites.test', certPem: pair.certPem, keyPem: pair.keyPem });
		f.core.certificates.releaseLease('app.sites.test', a.id);
		const attempts: string[] = [];
		f.core.certificates.setIssuer({
			issue: async (host) => {
				attempts.push(host);
				throw new Error('rate limited');
			},
		});
		await f.core.certificates.renewDue({ force: true });
		expect(attempts).toContain('app.sites.test');
		const count = () => attempts.filter((host) => host === 'app.sites.test').length;
		f.setClock(clockStart + 5 * 3_600_000);
		await f.core.certificates.renewDue({ force: true });
		expect(count()).toBe(1);
		f.setClock(clockStart + 6 * 3_600_000 + 1);
		await f.core.certificates.renewDue({ force: true });
		expect(count()).toBe(2);
	});
});
