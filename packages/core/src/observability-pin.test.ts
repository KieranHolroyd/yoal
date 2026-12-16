import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

/** "Pin to dashboard" for saved log queries (D431). */
const dir = mkdtempSync(join(tmpdir(), 'yoal-obs-pin-'));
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
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });
const stranger = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_2', role: 'owner' });

afterAll(() => {
	core.logExplorer.tailBus.closeAll();
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('ObservabilityService.pinSavedQuery', () => {
	test('a new dashboard takes the query, its title and its time range', () => {
		const saved = core.logExplorer.saved.create(owner, { name: 'Checkout errors', q: 'level:error', range: { relative: '24h' } });
		const { dashboard, added } = core.observability.pinSavedQuery(owner, saved.id, {});
		expect(dashboard.title).toBe('Checkout errors');
		expect(dashboard.spec.time).toEqual({ from: 'now-24h', to: 'now' });
		expect(added).toHaveLength(1);
		expect(added[0]!.viz).toBe('logs');
		const audit = core.audit.list({ orgId: 'org_1', action: 'dashboard.pin_log_query' });
		expect(audit).toHaveLength(1);
	});

	test('pins a chart onto an existing dashboard', () => {
		const target = core.observability.createFromDrafts(owner, { title: 'Ops' });
		const saved = core.logExplorer.saved.create(owner, { name: 'Rate', q: '| stats count() by bin(5m)', visibility: 'org' });
		const { dashboard, added } = core.observability.pinSavedQuery(member, saved.id, { dashboard: target.id, title: 'Line rate' });
		expect(dashboard.id).toBe(target.id);
		expect(dashboard.spec.panels.map((panel) => panel.title)).toEqual(['Line rate']);
		expect(added[0]!.viz).toBe('timeseries');
	});

	test('someone else’s personal query and another org’s query are not found', () => {
		const personal = core.logExplorer.saved.create(owner, { name: 'Mine', q: 'timeout' });
		expect(() => core.observability.pinSavedQuery(member, personal.id, {})).toThrow();
		expect(() => core.observability.pinSavedQuery(stranger, personal.id, {})).toThrow();
	});

	test('a patterns query is refused', () => {
		const saved = core.logExplorer.saved.create(owner, { name: 'Patterns', q: 'timeout | patterns' });
		expect(() => core.observability.pinSavedQuery(owner, saved.id, {})).toThrow(/cannot be a dashboard panel/);
	});
});
