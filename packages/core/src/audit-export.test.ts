import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { AuditEntry } from './audit.ts';

/** Audit export and the actor filter (D436). */
let clock = Date.UTC(2026, 11, 1);
const dir = mkdtempSync(join(tmpdir(), 'yoal-audit-export-'));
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
		now: () => clock,
	},
});
const ada = buildPrincipal({ kind: 'user', userId: 'user_ada', orgId: 'org_1', role: 'owner' });
const bob = buildPrincipal({ kind: 'user', userId: 'user_bob', orgId: 'org_1', role: 'owner' });
const other = buildPrincipal({ kind: 'user', userId: 'user_eve', orgId: 'org_2', role: 'owner' });

afterAll(() => {
	core.logExplorer.tailBus.closeAll();
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

for (let index = 0; index < 450; index++) {
	clock += 1_000;
	core.audit.record({ principal: index % 3 === 0 ? bob : ada, action: 'thing.do', resource: 'thing', resourceId: `t_${index}`, result: 'ok' });
}
core.audit.record({ principal: other, action: 'thing.do', resource: 'thing', resourceId: 'secret', result: 'ok' });

function collect(generator: Generator<AuditEntry[], { exported: number; truncated: boolean }>) {
	const entries: AuditEntry[] = [];
	for (;;) {
		const step = generator.next();
		if (step.done) return { entries, result: step.value };
		entries.push(...step.value);
	}
}

describe('audit export (D436)', () => {
	test('walks every page newest first, only the caller’s org, and audits itself', () => {
		const { entries, result } = collect(core.audit.exportPages({ principal: ada, format: 'csv', action: 'thing.do' }));
		expect(entries).toHaveLength(450);
		expect(result).toEqual({ exported: 450, truncated: false });
		// Newest first by (created_at, id), the cursor's order.
		for (let index = 1; index < entries.length; index++) {
			const [a, b] = [entries[index - 1]!, entries[index]!];
			expect(a.createdAt > b.createdAt || (a.createdAt === b.createdAt && a.id > b.id)).toBe(true);
		}
		expect(new Set(entries.map((entry) => entry.id)).size).toBe(450);
		expect(core.audit.list({ orgId: 'org_1', action: 'audit.export' })).toHaveLength(1);
	});

	test('filters by actor and stops at the cap', () => {
		const byBob = collect(core.audit.exportPages({ principal: ada, format: 'ndjson', actorId: 'user_bob', action: 'thing.do' }));
		expect(byBob.entries).toHaveLength(150);
		expect(byBob.entries.every((entry) => entry.actorId === 'user_bob')).toBe(true);
		const capped = collect(core.audit.exportPages({ principal: ada, format: 'ndjson', action: 'thing.do' }, 250));
		expect(capped.entries).toHaveLength(250);
		expect(capped.result).toEqual({ exported: 250, truncated: true });
		expect(core.audit.page({ principal: ada, actorId: 'user_bob', limit: 5 }).entries.every((entry) => entry.actorId === 'user_bob')).toBe(true);
	});

	test('needs project:read on the org', () => {
		const outsider = buildPrincipal({ kind: 'user', userId: 'user_x', orgId: 'org_1', role: 'viewer', granted: [] });
		expect(() => core.audit.exportPages({ principal: outsider, format: 'csv' }).next()).toThrow();
	});
});
