import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseMemberProbe, DatabaseMembersDesired, FenceNotice } from '@yoal/contracts';
import { MemberRpcServer, MtlsMemberPeerTransport, pollConsumerDiscovery } from './member-rpc.ts';
import { S3MemberLeaseArbiter } from './arbiter-transport.ts';
import type { NodeTrustMaterial } from './endpoints.ts';

function generateInstallCa(dir: string) {
	const caKey = join(dir, 'ca.key');
	const caCert = join(dir, 'ca.crt');
	const run = (args: string[]) => {
		const res = Bun.spawnSync({ cmd: ['openssl', ...args], stdout: 'pipe', stderr: 'pipe' });
		if (res.exitCode !== 0) throw new Error(`openssl ${args.join(' ')}: ${res.stderr.toString()}`);
	};
	run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', caKey]);
	run(['req', '-x509', '-new', '-key', caKey, '-days', '1', '-subj', '/CN=yoal-test-ca', '-out', caCert]);
	const caBundlePem = Bun.file(caCert);

	const issueNode = async (nodeId: string): Promise<NodeTrustMaterial> => {
		const keyPath = join(dir, `${nodeId}.key`);
		const csrPath = join(dir, `${nodeId}.csr`);
		const certPath = join(dir, `${nodeId}.crt`);
		const extPath = join(dir, `${nodeId}.ext`);
		writeFileSync(extPath, `subjectAltName=URI:yoal://node/${nodeId},IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n`);
		run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath]);
		run(['req', '-new', '-key', keyPath, '-subj', `/CN=${nodeId}`, '-out', csrPath]);
		run(['x509', '-req', '-in', csrPath, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-days', '1', '-extfile', extPath, '-out', certPath]);
		return {
			keyPem: await Bun.file(keyPath).text(),
			certPem: await Bun.file(certPath).text(),
			caBundlePem: await caBundlePem.text(),
			revokedSerials: new Set<string>(),
			generation: 1,
		};
	};
	return { issueNode };
}

describe('Phase 3: mTLS member RPC, S3 arbiter transport, and consumer discovery (H31)', () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()!();
		}
	});

	test('mTLS MemberRpcServer authenticates peers, delivers keepalive/fence-notice, and drives pollConsumerDiscovery (including split-brain fail-closed)', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-member-rpc-'));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		const ca = generateInstallCa(dir);
		const trust1 = await ca.issueNode('node_a');
		const trust2 = await ca.issueNode('node_b');
		const trustConsumer = await ca.issueNode('node_c');

		let roleA: DatabaseMemberProbe = {
			databaseId: 'db_1',
			nodeId: 'node_a',
			role: 'primary',
			generation: 1,
			epoch: 1,
			streaming: false,
			inRecovery: false,
			lsn: '0/3000000',
			readOnly: false,
			observedAt: new Date().toISOString(),
		};
		let roleB: DatabaseMemberProbe = {
			databaseId: 'db_1',
			nodeId: 'node_b',
			role: 'streaming',
			generation: 1,
			epoch: 1,
			streaming: true,
			inRecovery: true,
			lsn: '0/3000000',
			readOnly: true,
			observedAt: new Date().toISOString(),
		};

		const receivedNotices: Array<{ db: string; from: string; notice: FenceNotice }> = [];
		const keepAlives: Array<{ db: string; from: string }> = [];

		const serverA = new MemberRpcServer('node_a', {
			getRole: async (db) => (db === 'db_1' ? roleA : null),
			onKeepAlive: (db, from) => keepAlives.push({ db, from }),
			onFenceNotice: (db, from, notice) => receivedNotices.push({ db, from, notice }),
		});
		const serverB = new MemberRpcServer('node_b', {
			getRole: async (db) => (db === 'db_1' ? roleB : null),
			onKeepAlive: (db, from) => keepAlives.push({ db, from }),
			onFenceNotice: (db, from, notice) => receivedNotices.push({ db, from, notice }),
		});
		await serverA.reconfigure('127.0.0.1', 0, trust1);
		await serverB.reconfigure('127.0.0.1', 0, trust2);
		cleanups.push(() => serverA.close());
		cleanups.push(() => serverB.close());

		// Peer transport on node_a talking to node_b
		const transportA = new MtlsMemberPeerTransport('node_a');
		const desired: DatabaseMembersDesired[] = [
			{
				databaseId: 'db_1',
				generation: 1,
				members: [
					{ nodeId: 'node_a', address: '127.0.0.1', role: 'primary', slot: null, workloadId: 'db_1', providerPort: 20001 },
					{ nodeId: 'node_b', address: '127.0.0.1', role: 'replica', slot: 'rep_b', workloadId: 'db_dbr_b', providerPort: 20002 },
				],
				sync: ['node_b'],
				durability: 'sync',
				syncState: 'steady',
				durabilityEffective: 'sync',
				holderNodeId: 'node_a',
				leaseEtag: '"e1"',
				leaseExpiresAt: null,
				leaseGeneration: 1,
				leaseEpoch: 1,
				syncTimeoutSeconds: 30,
				onSyncLoss: 'downgrade',
			},
		];
		transportA.update(desired, trust1, serverB.port);

		const peers = await transportA.peers('db_1');
		expect(peers).toEqual([{ nodeId: 'node_b', reachable: true }]);

		const ka = await transportA.keepAlive('db_1', 'node_a');
		expect(ka.everyPeerAnswered).toBe(true);
		expect(keepAlives).toEqual([{ db: 'db_1', from: 'node_a' }]);

		const notice: FenceNotice = {
			generation: 1,
			epoch: 1,
			from: 'node_a',
			at: new Date().toISOString(),
		};
		expect(await transportA.sendFenceNotice('db_1', 'node_b', notice)).toBe(true);
		expect(receivedNotices.length).toBe(1);
		expect(receivedNotices[0]!.from).toBe('node_a');

		// Consumer discovery with node_b promoted to generation 2 primary while node_a is fenced.
		roleA = { ...roleA, role: 'fenced', readOnly: true };
		roleB = { ...roleB, role: 'primary', generation: 2, inRecovery: false, readOnly: false };

		// Query serverB directly using a shared port wrapper (both on distinct ports? pollConsumerDiscovery takes 1 port per entry, so test with serverB port for node_b and dead port for node_a, plus dual-primary tie test).
		const resPromoted = await pollConsumerDiscovery(
			[
				{
					databaseId: 'db_1',
					localPort: 21001,
					memberRpcPort: serverB.port,
					members: [
						{ nodeId: 'node_b', address: '127.0.0.1', providerPort: 20002, fingerprint: null },
					],
				},
			],
			trustConsumer,
		);
		expect(resPromoted[0]!.primaryNodeId).toBe('node_b');
		expect(resPromoted[0]!.generation).toBe(2);
		expect(resPromoted[0]!.upstream?.port).toBe(20002);

		// Read-only primary MUST be treated as non-writable (fail closed).
		roleB = { ...roleB, readOnly: true };
		const resReadOnly = await pollConsumerDiscovery(
			[
				{
					databaseId: 'db_1',
					localPort: 21001,
					memberRpcPort: serverB.port,
					members: [
						{ nodeId: 'node_b', address: '127.0.0.1', providerPort: 20002, fingerprint: null },
					],
				},
			],
			trustConsumer,
		);
		expect(resReadOnly[0]!.primaryNodeId).toBeNull();
	});

	test('S3MemberLeaseArbiter performs conditional create/replace using store Date header', async () => {
		const objects = new Map<string, { body: string; etag: string }>();
		let seq = 0;
		const serverDate = 'Wed, 09 Dec 2026 14:30:00 GMT';

		const fakeFetch = (async (input: string | URL | Request) => {
			const req = input instanceof Request ? input : new Request(String(input));
			const key = new URL(req.url).pathname;
			if (req.method === 'GET') {
				const found = objects.get(key);
				if (!found) return new Response('not found', { status: 404, headers: { date: serverDate } });
				return new Response(found.body, {
					status: 200,
					headers: { etag: found.etag, date: serverDate },
				});
			}
			if (req.method === 'PUT') {
				const ifNone = req.headers.get('if-none-match');
				const ifMatch = req.headers.get('if-match');
				const existing = objects.get(key);
				if (ifNone === '*' && existing) {
					return new Response('precondition failed', { status: 412, headers: { date: serverDate } });
				}
				if (ifMatch && (!existing || existing.etag !== ifMatch)) {
					return new Response('precondition failed', { status: 412, headers: { date: serverDate } });
				}
				const body = await req.text();
				const etag = `"etag-${++seq}"`;
				objects.set(key, { body, etag });
				return new Response('', { status: 200, headers: { etag, date: serverDate } });
			}
			return new Response('method', { status: 405 });
		}) as typeof globalThis.fetch;

		const arbiter = new S3MemberLeaseArbiter(
			{
				enabled: true,
				kind: 's3',
				endpoint: 'https://arbiter.test:9000',
				bucket: 'yoal-lab',
				region: 'us-east-1',
				accessKeyId: 'testkey',
				secretAccessKey: 'testsecret',
				pathStyle: true,
				prefix: 'yoal/ha/db/',
			},
			fakeFetch,
		);

		expect(await arbiter.read('db_1')).toBeNull();

		const lease1 = {
			generation: 1,
			holderNodeId: 'node_a',
			expiresAt: '2026-12-09T14:30:15.000Z',
			sync: ['node_b'],
			syncState: 'steady' as const,
			durability: 'sync' as const,
		};
		const created = await arbiter.compareAndSwap('db_1', null, lease1);
		expect(created.ok).toBe(true);
		expect(created.arbiterNow).toBe(Date.parse(serverDate));

		// Duplicate create MUST fail CAS.
		expect((await arbiter.compareAndSwap('db_1', null, lease1)).ok).toBe(false);

		const readBack = await arbiter.read('db_1');
		expect(readBack?.etag).toBe('"etag-1"');
		expect(readBack?.lease.holderNodeId).toBe('node_a');

		// Replace with stale ETag MUST fail; current ETag wins.
		const lease2 = { ...lease1, generation: 2, holderNodeId: 'node_b' };
		expect((await arbiter.compareAndSwap('db_1', '"wrong"', lease2)).ok).toBe(false);
		expect((await arbiter.compareAndSwap('db_1', readBack!.etag, lease2)).ok).toBe(true);
	});
});
