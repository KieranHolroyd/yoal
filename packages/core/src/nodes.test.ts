import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-nodes-'));
const opened = createDb({ path: ':memory:' });
const clock = Date.now();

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

const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

function joinNode(name: string) {
	return core.nodes.join({ token: core.nodes.createJoinToken(admin, name).token, name });
}

describe('node settings', () => {
	const worker = joinNode('homelab');

	test('needs a platform admin', () => {
		expect(() => core.nodes.update(member, worker.nodeId, { name: 'nope' })).toThrow(/Platform admin/);
	});
});

describe('identity projection (O008)', () => {
	test('identityFor matches desiredState().identity and is null off the identity node', async () => {
		const plain = joinNode('plain-node');
		const direct = core.nodes.identityFor(plain.token);
		const composed = (await core.nodes.desiredState(plain.token)).identity ?? null;
		expect(direct).toEqual(composed);
		expect(direct).toBeNull();
	});
});

describe('node removal', () => {
	const now = Date.now();

	test('refuses while projects are placed on it or workloads run there', () => {
		const busy = joinNode('busy');
		opened.sqlite.run(
			`INSERT INTO projects (id, org_id, slug, name, runtime, placement, created_by, created_at, updated_at)
			 VALUES ('prj_pin', 'org_1', 'pinned-app', 'Pinned app', 'process', ?, 'user_1', ?, ?)`,
			[busy.nodeId, now, now],
		);
		expect(() => core.nodes.remove(admin, busy.nodeId)).toThrow(/projects placed on it \("Pinned app"\)/);

		opened.sqlite.run(`UPDATE projects SET placement = 'auto' WHERE id = 'prj_pin'`);
		opened.sqlite.run(
			`INSERT INTO workloads (id, org_id, project_id, deployment_id, node_id, runtime, status, spec_json, memory_mb, created_at, updated_at)
			 VALUES ('wl_pin', 'org_1', 'prj_pin', 'dep_pin', ?, 'process', 'running', '{}', 128, ?, ?)`,
			[busy.nodeId, now, now],
		);
		expect(() => core.nodes.remove(admin, busy.nodeId)).toThrow(/app workloads \("Pinned app"\)/);
		expect(core.nodes.get(busy.nodeId).name).toBe('busy');

		// A deleted project's leftover workload no longer pins the node.
		opened.sqlite.run(`UPDATE projects SET deleted_at = ? WHERE id = 'prj_pin'`, [now]);
		expect(core.nodes.removalBlockers(busy.nodeId)).toEqual([]);
		core.nodes.remove(admin, busy.nodeId);
	});

	test('revokes the token, drops volume registrations and requeues claimed builds', async () => {
		const gone = joinNode('retiring');
		opened.sqlite.run(
			`INSERT INTO node_volumes (id, node_id, name, kind, source_key, mount_path, fs_type, status, created_by, created_at, updated_at)
			 VALUES ('vol_gone', ?, 'data', 'filesystem', 'uuid:gone', '/mnt/data', 'ext4', 'ready', 'user_1', ?, ?)`,
			[gone.nodeId, now, now],
		);
		opened.sqlite.run(
			`INSERT INTO builds (id, org_id, project_id, git_source_id, status, ref, node_id, created_by, created_at, claimed_at)
			 VALUES ('bld_gone', 'org_1', 'prj_x', 'gs_x', 'building', 'main', ?, 'user_1', ?, ?)`,
			[gone.nodeId, now, now],
		);
		const before = core.nodes.stateVersion();

		expect(core.nodes.remove(admin, gone.nodeId)).toEqual({ ok: true, requeuedBuilds: 1 });

		expect(() => core.nodes.get(gone.nodeId)).toThrow(/Node/);
		expect(() => core.nodes.authenticate(gone.token)).toThrow(/Unknown node token/);
		await expect(core.nodes.desiredState(gone.token)).rejects.toThrow(/Unknown node token/);
		expect(opened.sqlite.query(`SELECT count(*) AS n FROM node_volumes WHERE node_id = ?`).get(gone.nodeId)).toEqual({ n: 0 });
		expect(opened.sqlite.query(`SELECT status, node_id AS nodeId FROM builds WHERE id = 'bld_gone'`).get()).toEqual({
			status: 'queued',
			nodeId: null,
		});
		expect(core.nodes.stateVersion()).toBeGreaterThan(before);
		expect(core.audit.list({ principal: admin, limit: 5, action: 'node.remove' }).map((entry) => entry.resourceId)).toContain(gone.nodeId);
	});
});

describe('join activities (D315)', () => {
	const activityFor = (tokenId: string) =>
		opened.sqlite
			.query<{ status: string; message: string | null; error: string | null; subject_id: string | null }, [string]>(
				"SELECT status, message, error, subject_id FROM activities WHERE source = 'node-join' AND source_id = ?",
			)
			.get(tokenId);
	const latestTokenId = () =>
		opened.sqlite.query<{ id: string }, []>('SELECT id FROM node_join_tokens ORDER BY rowid DESC LIMIT 1').get()!.id;

	test('a join command waits, the join runs, and the first heartbeat finishes it', () => {
		const { token } = core.nodes.createJoinToken(admin, 'newbox');
		const tokenId = latestTokenId();
		expect(activityFor(tokenId)).toMatchObject({ status: 'waiting', subject_id: null });

		const joined = core.nodes.join({ token, name: 'newbox' });
		expect(activityFor(tokenId)).toMatchObject({ status: 'running', subject_id: joined.nodeId });

		core.nodes.heartbeat(joined.token, {
			nodeId: joined.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: 1,
			status: 'online',
			caddyOk: true,
			releases: [],
			capabilities: [],
		});
		expect(activityFor(tokenId)).toMatchObject({ status: 'succeeded', message: 'newbox joined and checked in.' });
	});

	test('a join command nobody runs fails when it expires', () => {
		core.nodes.createJoinToken(admin, 'never');
		const tokenId = latestTokenId();
		opened.sqlite.run('UPDATE node_join_tokens SET expires_at = ? WHERE id = ?', [clock - 1, tokenId]);
		core.nodes.markStale();
		expect(activityFor(tokenId)).toMatchObject({ status: 'failed', error: expect.stringContaining('expired') });
	});

	test('cancelling a waiting join withdraws its command; a used one cannot be cancelled', async () => {
		const { token } = core.nodes.createJoinToken(admin, 'withdrawn');
		const tokenId = latestTokenId();
		const activityId = opened.sqlite
			.query<{ id: string }, [string]>("SELECT id FROM activities WHERE source = 'node-join' AND source_id = ?")
			.get(tokenId)!.id;
		await core.inbox!.activities.cancel(admin, activityId);
		expect(activityFor(tokenId)).toMatchObject({ status: 'cancelled', message: 'The join command was withdrawn.' });
		expect(() => core.nodes.join({ token, name: 'withdrawn' })).toThrow(/Invalid or expired join token/);

		const used = core.nodes.createJoinToken(admin, 'usedbox');
		const usedId = latestTokenId();
		core.nodes.join({ token: used.token, name: 'usedbox' });
		expect(() => core.nodes.revokeJoinToken(admin, usedId)).toThrow(/already used/);
	});
});
