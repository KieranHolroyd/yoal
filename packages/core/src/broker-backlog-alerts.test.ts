import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES, evaluateBacklog } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

describe('evaluateBacklog (D416)', () => {
	const rule = { threshold: 100, forMinutes: 5, enabled: true };
	const clear = { breachSince: null, firingSince: null };

	test('fires only after the breach outlasts the window, once', () => {
		let step = evaluateBacklog(rule, clear, 150, 0);
		expect(step).toEqual({ state: { breachSince: 0, firingSince: null }, event: null });
		step = evaluateBacklog(rule, step.state, 200, 4 * 60_000);
		expect(step.event).toBeNull();
		step = evaluateBacklog(rule, step.state, 200, 5 * 60_000);
		expect(step).toEqual({ state: { breachSince: 0, firingSince: 5 * 60_000 }, event: 'fire' });
		step = evaluateBacklog(rule, step.state, 300, 6 * 60_000);
		expect(step.event).toBeNull();
		step = evaluateBacklog(rule, step.state, 100, 7 * 60_000);
		expect(step).toEqual({ state: clear, event: 'resolve' });
	});

	test('a dip resets the window; a missing stream or a disabled rule resolves', () => {
		let step = evaluateBacklog(rule, clear, 150, 0);
		step = evaluateBacklog(rule, step.state, 50, 60_000);
		expect(step).toEqual({ state: clear, event: null });
		expect(evaluateBacklog(rule, { breachSince: 0, firingSince: 1 }, null, 2).event).toBe('resolve');
		expect(evaluateBacklog({ ...rule, enabled: false }, { breachSince: 0, firingSince: 1 }, 500, 2).event).toBe('resolve');
	});
});

describe('broker backlog alerts end to end (D416)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-broker-backlog-'));
	const opened = createDb({ path: ':memory:' });
	let clock = Date.parse('2026-12-01T10:00:00Z');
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
			features: { ...DEFAULT_FEATURES, BROKERS: true },
		},
	});
	const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
	afterAll(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const stream = (pending: number, ackPending: number) => ({
		stream: 'YOAL_Q_emails',
		queue: 'emails',
		subjects: [],
		storage: 'file' as const,
		retention: 'workqueue',
		messages: pending,
		bytes: 0,
		maxBytes: null,
		firstAt: null,
		lastAt: null,
		consumerCount: 1,
		pending,
		ackPending,
		redelivered: 0,
		consumers: [],
	});

	test('a stream backed up past the window notifies the org, and resolves', async () => {
		const nodeId = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' }).nodeId;
		opened.sqlite.run("UPDATE nodes SET status = 'online', capabilities_json = '[\"brokers\"]' WHERE id = ?", [nodeId]);
		const broker = core.brokers.create(owner, { name: 'jobs', placement: nodeId });
		core.brokers.setBacklogAlert(owner, 'jobs', { stream: 'YOAL_Q_emails', threshold: 100, forMinutes: 2 });
		const report = async (pending: number, ackPending: number) => {
			await core.brokers.ingestTelemetry(nodeId, [], [{ brokerId: broker.id, at: new Date(clock).toISOString(), truncated: false, streams: [stream(pending, ackPending)] }]);
		};
		const notes = () =>
			opened.sqlite.query<{ topic: string; title: string }, []>("SELECT topic, title FROM notifications WHERE group_key LIKE 'broker-backlog:%' ORDER BY created_at").all();
		await report(80, 40);
		clock += 60_000;
		await report(90, 40);
		expect(notes()).toEqual([]);
		clock += 60_000;
		await report(90, 40);
		expect(notes().map((note) => note.topic)).toEqual(['alert.firing']);
		expect(core.brokers.listBacklogAlerts(owner, 'jobs')[0]).toMatchObject({ lastValue: 130, firingSince: new Date(clock).toISOString() });
		clock += 60_000;
		await report(10, 0);
		expect(notes().map((note) => note.topic)).toEqual(['alert.firing', 'alert.resolved']);
		core.brokers.deleteBacklogAlert(owner, 'jobs', 'YOAL_Q_emails');
		expect(core.brokers.listBacklogAlerts(owner, 'jobs')).toEqual([]);
	});
});
