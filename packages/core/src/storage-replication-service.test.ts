import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { storageGatewayHost } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-storage-repl-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-07T10:00:00Z');
const core: Core = createCore({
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
		now: () => clock,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const otherOrg = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_2', role: 'owner' });
const edge = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
const worker = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'worker').token, name: 'worker' });
const worker2 = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'worker-2').token, name: 'worker-2' });
for (const node of [edge, worker, worker2]) core.nodes.update(owner, node.nodeId, { sliceMemoryMb: 4096 });
core.nodes.update(owner, worker.nodeId, { publicAddress: '10.47.1.2:8080' });
core.nodes.update(owner, worker2.nodeId, { publicAddress: '10.47.1.3:8080' });

const desiredOn = async (token: string, name: string) =>
	(await core.nodes.desiredState(token)).workloads.find((item) => item.projectSlug === name);

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('storage replication', () => {
	test('a worker source pushes to a worker target with a scoped read-write key', async () => {
		core.storage.create(owner, { name: 'primary-store', placement: worker.nodeId, buckets: ['uploads', 'avatars'] });
		core.storage.create(owner, { name: 'passive-store', placement: worker2.nodeId });
		const sourceBefore = (await desiredOn(worker.token, 'primary-store'))!;

		const added = core.storageReplication.add(owner, 'primary-store', { target: 'passive-store' });
		expect(added).toMatchObject({
			sourceName: 'primary-store',
			targetName: 'passive-store',
			status: 'pending',
			runnerNodeId: worker.nodeId,
			objectsCopied: 0,
		});
		// The target gets its own copy of each bucket as ordinary desired state.
		expect(core.storage.get(owner, 'passive-store').buckets.map((bucket) => bucket.name)).toEqual(['avatars', 'uploads']);

		const source = (await desiredOn(worker.token, 'primary-store'))!;
		const target = (await desiredOn(worker2.token, 'passive-store'))!;
		const link = source.objectStorage!.replication[0]!;
		expect(link).toMatchObject({
			id: added.id,
			direction: 'push',
			peerId: target.id,
			endpoint: 'http://10.47.1.3:8080',
			host: storageGatewayHost(target.id),
			buckets: ['avatars', 'uploads'],
			intervalSeconds: 15 * 60,
		});
		expect(source.objectStorage!.keysVersion).not.toBe(sourceBefore.objectStorage!.keysVersion);
		expect(source.activationVersion).toBe(sourceBefore.activationVersion);
		expect(target.objectStorage!.users).toContainEqual({
			accessKeyId: link.accessKeyId,
			grants: [
				{ bucket: 'avatars', mode: 'read-write' },
				{ bucket: 'uploads', mode: 'read-write' },
			],
		});
		// The runner holds the link secret; the peer holds the same secret for its scoped user.
		const runnerActivation = core.workloads.activation(worker.nodeId, source.id);
		const peerActivation = core.workloads.activation(worker2.nodeId, target.id);
		expect(runnerActivation.storageAdmin!.replication[added.id]).toBeTruthy();
		expect(peerActivation.storageAdmin!.users[link.accessKeyId]).toBe(runnerActivation.storageAdmin!.replication[added.id]!);
		// The peer's root key never leaves its own node.
		expect(JSON.stringify(runnerActivation)).not.toContain(peerActivation.storageAdmin!.rootSecretAccessKey);
	});

	test('refuses same-node, public, chained and cross-org targets', () => {
		core.storage.create(owner, { name: 'same-a', placement: edge.nodeId });
		core.storage.create(owner, { name: 'same-b', placement: edge.nodeId });
		expect(() => core.storageReplication.add(owner, 'same-a', { target: 'same-b' })).toThrow(/another node/);
		expect(() => core.storageReplication.add(owner, 'passive-store', { target: 'same-a' })).toThrow(/itself a replication target/);
		expect(() => core.storageReplication.add(owner, 'same-a', { target: 'passive-store' })).toThrow(/already the target/);
		expect(() => core.storageReplication.list(otherOrg, 'primary-store')).toThrow(/not found/i);
		expect(() => core.storageReplication.add(otherOrg, 'primary-store', { target: 'passive-store' })).toThrow(/not found/i);
	});
});
