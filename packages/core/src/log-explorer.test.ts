import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { type LogSearchResult } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/**
 * Logs Explorer service against a real core: tenancy (§15 "cross-tenant leakage"), platform
 * scopes, store selection, and the live tail over `LogService.append*`.
 */
const dir = mkdtempSync(join(tmpdir(), 'yoal-log-explorer-'));
const opened = createDb({ path: ':memory:' });
let clock = Date.parse('2026-11-25T10:00:00Z');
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

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_1', role: 'owner', platformAdmin: true });
// The guest lives in its own org: in a bare core (no Better Auth member rows) a project binding
// bumps the org's IAM version, which retires the legacy-role fallback the other principals use.
const guestOwner = buildPrincipal({ kind: 'user', userId: 'user_g', orgId: 'org_g', role: 'owner' });
const guest = buildPrincipal({ kind: 'user', userId: 'user_guest', orgId: 'org_g', role: 'guest' });
const otherOrg = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_2', role: 'owner' });

const ids: Record<string, string> = {};

async function project(principal: typeof owner, slug: string): Promise<string> {
	await core.projects.create(principal, {
		name: slug,
		slug,
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	return core.projects.requireRow(principal, slug).id;
}

function line(principal: typeof owner, projectId: string, message: string, level: 'info' | 'warn' | 'error' = 'info'): void {
	clock += 10;
	core.logs.appendSystem({ orgId: principal.orgId, projectId, message, level });
}

const recent = (extra: Record<string, unknown> = {}) => ({ from: clock - 3_600_000, to: clock + 1, ...extra });
const bodies = (result: LogSearchResult): string[] => result.records.map((record) => record.body);

beforeAll(async () => {
	ids.api = await project(owner, 'shop');
	ids.web = await project(owner, 'blog');
	ids.secret = await project(otherOrg, 'vault');
	opened.sqlite.run(
		`INSERT INTO databases (id, org_id, name, version, node_id, host_port, memory_mb, owner_secret, monitor_secret, created_by, created_at, updated_at)
		 VALUES ('db_main', 'org_1', 'main-db', '17', 'node_x', 5432, 256, 'x', 'x', 'user_1', ?, ?)`,
		[clock, clock],
	);
	opened.sqlite.run(`INSERT INTO nodes (id, name, token_hash, created_at, updated_at) VALUES ('node_p', 'edge-p', 'x', ?, ?)`, [clock, clock]);
	ids.gOne = await project(guestOwner, 'g-one');
	ids.gTwo = await project(guestOwner, 'g-two');
	line(guestOwner, ids.gOne!, 'guest project line');
	line(guestOwner, ids.gTwo!, 'other guest-org project line');
	core.ctx.iam.grantGuestProject({ orgId: 'org_g', userId: 'user_guest', projectId: ids.gOne!, roleId: 'viewer', createdBy: 'user_g' });
	line(owner, ids.api!, 'api request ok');
	line(owner, ids.api!, 'api timeout talking to db', 'error');
	line(owner, ids.web!, 'web started');
	line(otherOrg, ids.secret!, 'org2 secret timeout', 'error');
	clock += 10;
	core.logs.appendServiceSystem({ kind: 'database', serviceId: 'db_main', orgId: 'org_1', message: 'checkpoint timeout', level: 'warn' });
	clock += 10;
	opened.sqlite.run(
		`INSERT INTO log_records (org_id, scope_kind, scope_id, stream, source, severity_number, body, ts, observed_ts)
		 VALUES ('platform', 'platform', 'node_p', 'unit:yoal-agent', 'platform', 17, 'agent crashed timeout', ?, ?)`,
		[clock, clock],
	);
});

afterAll(() => {
	core.logExplorer.tailBus.closeAll();
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('boundary and tenancy', () => {
	test('org A never sees org B, even when it names B’s scope', async () => {
		const named = await core.logExplorer.search(owner, recent({ scopes: [{ kind: 'project', id: ids.secret }] }));
		expect(named.records).toEqual([]);
		const mine = await core.logExplorer.search(otherOrg, recent());
		expect(bodies(mine)).toEqual(['org2 secret timeout']);
		const reverse = await core.logExplorer.search(otherOrg, recent({ scopes: [{ kind: 'project', id: ids.api }] }));
		expect(reverse.records).toEqual([]);
		expect(await core.logExplorer.get(otherOrg, mine.records[0]!.id)).not.toBeNull();
		const ownerRecord = (await core.logExplorer.search(owner, recent({ q: 'api request' }))).records[0]!;
		expect(await core.logExplorer.get(otherOrg, ownerRecord.id)).toBeNull();
		expect((await core.logExplorer.context(otherOrg, { id: ownerRecord.id })).anchor).toBeNull();
	});

	test('a project-only principal sees only its project', async () => {
		const result = await core.logExplorer.search(guest, recent());
		expect(bodies(result)).toEqual(['guest project line']);
		const other = await core.logExplorer.search(guest, recent({ scopes: [{ kind: 'project', id: ids.gTwo }] }));
		expect(other.records).toEqual([]);
		const capabilities = await core.logExplorer.capabilities(guest);
		expect(capabilities.scopes.map((scope) => scope.id)).toEqual([ids.gOne!]);
	});

	test('only platform admins read platform records, and those reads are audited', async () => {
		const platform = [{ kind: 'platform' as const, id: 'node_p' }];
		expect((await core.logExplorer.search(owner, recent({ scopes: platform }))).records).toEqual([]);
		expect((await core.logExplorer.search(otherOrg, recent({ scopes: platform }))).records).toEqual([]);
		const auditCount = (): number =>
			opened.sqlite.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'logs.read_platform'`).get()!.n;
		expect(auditCount()).toBe(0);
		// The default read never includes platform scopes, even for an admin.
		expect(bodies(await core.logExplorer.search(admin, recent({ q: 'crashed' })))).toEqual([]);
		expect(auditCount()).toBe(0);
		const read = await core.logExplorer.search(admin, recent({ scopes: platform }));
		expect(bodies(read)).toEqual(['agent crashed timeout']);
		expect(read.records[0]!.scopeName).toBe('edge-p');
		expect(auditCount()).toBe(1);
		const record = await core.logExplorer.get(admin, read.records[0]!.id);
		expect(record?.body).toBe('agent crashed timeout');
		expect(auditCount()).toBe(2);
		expect(await core.logExplorer.get(owner, read.records[0]!.id)).toBeNull();
	});
});
