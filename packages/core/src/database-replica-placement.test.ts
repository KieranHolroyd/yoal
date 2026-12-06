import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { nodeCapabilities } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/** D256: replicas placed without naming a node, from `replica add` and from `create`. */

const dir = mkdtempSync(join(tmpdir(), 'yoal-db-replica-placement-'));
const opened = createDb({ path: ':memory:' });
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
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

function enrol(name: string, zone: string, roles: string[], address: string | null): string {
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, name).token, name });
	opened.sqlite.run(
		'UPDATE nodes SET status = ?, zone = ?, roles_json = ?, capabilities_json = ?, private_address = ?, slice_memory_mb = ? WHERE id = ?',
		['online', zone, JSON.stringify(roles), JSON.stringify([...nodeCapabilities]), address, 8192, joined.nodeId],
	);
	return joined.nodeId;
}
const ALL = ['ingress', 'control', 'compute', 'data'];
const primary = enrol('a-primary', 'zone-a', ALL, '10.47.1.2');
const sameZone = enrol('b-same-zone', 'zone-a', ['compute', 'data'], '10.47.1.3');
const otherZone = enrol('c-other-zone', 'zone-b', ['compute', 'data'], '10.47.1.4');
enrol('d-compute-only', 'zone-c', ['compute'], '10.47.1.5');

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('replica add without a node', () => {
	test('picks another data node in a new failure domain, never the primary or a compute-only node', () => {
		core.databases.create(owner, { name: 'auto', placement: primary });
		const first = core.databaseReplicas.add(owner, 'auto', {});
		expect(first.nodeId).toBe(sameZone);
		expect(first.sameNode).toBe(false);
		const second = core.databaseReplicas.add(owner, 'auto', {});
		expect(second.nodeId).toBe(otherZone);
		// Two data nodes besides the primary are used; the compute-only node never qualifies.
		expect(() => core.databaseReplicas.add(owner, 'auto', {})).toThrow(/No node can take a replica of "auto".*Name one with `node`/);
	});
});
