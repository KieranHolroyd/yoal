import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { createCore } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-ingress-relay-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** An edge (control) and a worker ingress on the managed overlay, CONTROL_STANDBY off. */
async function fleet() {
	const dir = mkdtempSync(join(root, 'core-'));
	const opened = createDb({ path: ':memory:' });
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
			acmeEmail: 'ops@control.test',
			features: { ...DEFAULT_FEATURES, INGRESS_SET: true, CONTROL_STANDBY: false },
		},
	});
	const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
	const join_ = (name: string, mode: 'edge' | 'worker', roles: string[], address: string) => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, name).token, name });
		opened.sqlite.run('UPDATE nodes SET mode = ?, roles_json = ?, private_address = ?, public_address = ?, network_mode = ? WHERE id = ?', [
			mode,
			JSON.stringify(roles),
			address,
			`${address}:443`,
			'yoal',
			joined.nodeId,
		]);
		core.nodes.heartbeat(joined.token, {
			nodeId: joined.nodeId,
			agentVersion: '0.1.0',
			actualStateVersion: 0,
			status: 'online',
			caddyOk: true,
			capabilities: ['ingress-set'],
			releases: [],
		});
		return joined;
	};
	const edge = join_('edge', 'edge', ['ingress', 'compute', 'data', 'control'], '10.47.1.1');
	const worker = join_('worker', 'worker', ['ingress', 'compute', 'data'], '10.47.1.2');
	return { core, edge, worker };
}

describe('platform relay from a worker ingress (HA-PLAN G5)', () => {
	test('relays to the first ingress over its plain overlay listener, the only port the overlay admits', async () => {
		const { core, worker } = await fleet();
		const state = await core.nodes.desiredState(worker.token);
		expect(state.ingress?.platform).toEqual({ host: 'control.test', upstream: 'http://10.47.1.1:8080' });
	});

	test('the control node still dials its own socket', async () => {
		const { core, edge } = await fleet();
		const state = await core.nodes.desiredState(edge.token);
		expect(state.ingress?.platform?.upstream).toBe('unix//run/yoal/control.sock');
	});
});
