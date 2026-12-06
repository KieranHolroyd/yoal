import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES, type FeatureName } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { ValidationError } from './errors.ts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/**
 * Blueprint HA keys (HA-PLAN §8, W14; Wave 5 lane C): the §8 example plans as the exact list of
 * refusals with the flags off, plans and applies on a fixture fleet with them on, re-applies as a
 * no-op, fails `requires` shortfalls with the gap, and never half-applies.
 */
const dir = mkdtempSync(join(tmpdir(), 'yoal-blueprints-ha-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-21T10:00:00Z');
const features = { ...DEFAULT_FEATURES, BLUEPRINTS: true, BACKUPS_RESTORE: true };
const HA_FLAGS: FeatureName[] = ['RELEASE_PHASE', 'SYNC_REPLICA', 'DB_AUTO_PROMOTE', 'PITR', 'PITR_REWIND', 'STEERING', 'REGIONS'];
const setFlags = (on: boolean) => {
	for (const name of HA_FLAGS) (features as Record<string, boolean>)[name] = on;
};

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'apps.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		features,
		pitrRepository: {
			kind: 's3',
			endpoint: 'https://s3.test',
			bucket: 'yoal-pitr',
			region: 'us-east-1',
			pathPrefix: 'yoal/pitr',
			forcePathStyle: true,
			accessKeyId: 'access-key',
			secretAccessKey: 'super-secret-key',
		},
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

/** Every problem a failed plan reports, as `path: message`. */
async function problems(document: string, principal = owner): Promise<string[]> {
	try {
		await core.blueprints.plan(principal, { document });
	} catch (error) {
		if (error instanceof ValidationError) return (error.issues as { path: string[]; message: string }[]).map((issue) => `${issue.path.join('.')}: ${issue.message}`);
		throw error;
	}
	return [];
}

describe('review fixes', () => {
	const agentPrincipal = buildPrincipal({ kind: 'mcp', userId: 'user_1', orgId: 'org_1', role: 'owner', clientId: 'client_1' });
	const doc = (body: string) => `apiVersion: yoal/v1\nname: ha-fixes\ndatabases:\n${body}\n`;

	test('AI agents (MCP) cannot change failover or durability through a blueprint', async () => {
		setFlags(true);
		expect(await problems(doc('  solo: { engine: postgres, durability: sync }'), agentPrincipal)).toEqual(
			expect.arrayContaining([
				'databases.solo.durability: AI agents cannot change durability through a blueprint; it changes how the database commits. Apply it from the dashboard or CLI.',
			]),
		);
		expect(await problems(doc('  solo: { engine: postgres, failover: auto, acceptDataLoss: true }'), agentPrincipal)).toEqual(
			expect.arrayContaining([
				'databases.solo.failover: AI agents cannot change failover through a blueprint; it arms or disarms automatic promotion. Apply it from the dashboard or CLI.',
			]),
		);
		// Reads and other keys stay open to agents.
		expect(await problems(doc('  solo: { engine: postgres, failover: manual }'), agentPrincipal)).toEqual([]);
	});
});
