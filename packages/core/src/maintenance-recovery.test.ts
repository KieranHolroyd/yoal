import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { systemAlertTopic } from './alerts.ts';
import { createCore, type Core } from './index.ts';
import { certificateIssueReason } from './maintenance.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-maint-recovery-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
const clock = Date.parse('2026-12-13T12:00:00Z');

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

const node = (id: string, name: string) =>
	opened.sqlite.run(`INSERT INTO nodes (id, name, token_hash, last_heartbeat_at, created_at, updated_at) VALUES (?, ?, 'x', ?, ?, ?)`, [id, name, clock, clock, clock]);
const fired = (nodeId: string, at: number) =>
	opened.sqlite.run('INSERT INTO alert_state (key, last_fired_at, last_value) VALUES (?, ?, ?)', [`node_offline:${nodeId}`, at, 'offline']);
const titles = () => opened.sqlite.query<{ title: string; severity: string; body: string }, []>('SELECT title, severity, body FROM notifications').all();
const stateKeys = () =>
	opened.sqlite
		.query<{ key: string }, []>("SELECT key FROM alert_state WHERE key LIKE 'node_offline:%' ORDER BY key")
		.all()
		.map((row) => row.key);

describe('node offline alerts resolve', () => {
	test('a node back from an offline alert is announced once; one still down is not; a stale row is cleared quietly', async () => {
		node('nod_back', 'edge-back');
		node('nod_down', 'edge-down');
		node('nod_old', 'edge-old');
		fired('nod_back', clock - 10 * 60_000);
		fired('nod_down', clock - 10 * 60_000);
		fired('nod_old', clock - 3 * 86_400_000);
		fired('nod_gone', clock - 60_000);

		await core.maintenance.resolveRecoveredNodes(new Set(['nod_down']));

		expect(titles()).toEqual([{ title: 'Node back online', severity: 'success', body: 'Node edge-back (nod_back) is healthy again.' }]);
		expect(stateKeys()).toEqual(['node_offline:nod_down']);

		// The next sweep has nothing left to say.
		await core.maintenance.resolveRecoveredNodes(new Set(['nod_down']));
		expect(titles()).toHaveLength(1);
	});
});

describe('built-in alert topics', () => {
	test('only a database primary failover is a database failover; node health is node.status', () => {
		expect(systemAlertTopic('failover:database:db_1', false)).toBe('database.failover');
		expect(systemAlertTopic('failover:replica:wrl_1', false)).toBe('alert.firing');
		expect(systemAlertTopic('failover:replica:wrl_1', true)).toBe('alert.resolved');
		expect(systemAlertTopic('database_storage:db_1', false)).toBe('alert.firing');
		expect(systemAlertTopic('node_offline:nod_1', true)).toBe('node.status');
	});
});

describe('certificate issuance alerts', () => {
	const lego =
		'lego exited 1 for kieranlab.dev: 2026-12-13T20:50:07Z WARN  Cleaning up failed. domain=kieranlab.dev error="cloudflare: failed to find zone kieranlab.dev.: zone could not be found"\n' +
		'2026-12-13T20:50:08Z ERROR Error error="obtain certificate: resolver: one or more domains had a problem: [kieranlab.dev: dns01: error presenting token (kieranlab.dev): cloudflare: failed to find zone kieranlab.dev.: zone could not be found]"';

	test("lego's last error is the reason", () => {
		expect(certificateIssueReason(lego)).toBe(
			'obtain certificate: resolver: one or more domains had a problem: [kieranlab.dev: dns01: error presenting token (kieranlab.dev): cloudflare: failed to find zone kieranlab.dev.: zone could not be found]',
		);
		expect(certificateIssueReason('no online ingress can hold the ACME lease')).toBe('no online ingress can hold the ACME lease');
	});

	test('a failed order alerts once per cooldown and resolves when the certificate is issued', async () => {
		const before = titles().length;
		expect(await core.maintenance.certificateIssueAlerts({ renewed: [], errors: [{ host: '*.kieranlab.dev', error: lego }] })).toEqual(['cert:issue:*.kieranlab.dev']);
		await core.maintenance.certificateIssueAlerts({ renewed: [], errors: [{ host: '*.kieranlab.dev', error: lego }] });
		const fired = titles().slice(before);
		expect(fired).toHaveLength(1);
		expect(fired[0]).toMatchObject({ title: 'Certificate for *.kieranlab.dev cannot be issued', severity: 'critical' });
		expect(fired[0]!.body).toContain('failed to find zone kieranlab.dev');

		await core.maintenance.certificateIssueAlerts({ renewed: ['*.kieranlab.dev', 'other.dev'], errors: [] });
		expect(titles().slice(before + 1)).toEqual([
			{ title: 'Certificate for *.kieranlab.dev issued', severity: 'success', body: 'The certificate was issued after earlier failures.' },
		]);
	});
});
