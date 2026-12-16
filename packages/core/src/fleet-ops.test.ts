import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { evaluateHaVerify, haVerifyOutcome, type HaVerifyFacts } from './ha-verify.ts';
import { PLATFORM_ROLLBACK_PICKUP_MS } from './platform-rollback.ts';

/**
 * Safe fleet operations: maintenance mode (D452), taints at join (D454), the rollout hold and
 * maintenance skip (D455), the dashboard platform rollback (D450) and HA post-apply checks (D451).
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-fleet-ops-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const member = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });

interface Node {
	nodeId: string;
	token: string;
	name: string;
}

function fleet() {
	const opened = createDb({ path: ':memory:' });
	let clock = Date.UTC(2026, 11, 15, 12, 0, 0);
	const core: Core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.9.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, `objects-${clock}-${Math.random()}`), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.9.0',
			releaseRepo: 'owner/yoal',
			now: () => clock,
		},
	});
	const capabilities = ['node-update', 'node-update-guard', 'control-rollback'];
	const beat = (node: Node, extra: Record<string, unknown> = {}) =>
		core.nodes.heartbeat(node.token, {
			nodeId: node.nodeId,
			agentVersion: '0.8.0',
			actualStateVersion: core.nodes.stateVersion(),
			status: 'online',
			caddyOk: true,
			releases: [],
			capabilities,
			...extra,
		});
	const enrol = (name: string, options: Parameters<Core['nodes']['createJoinToken']>[2] = {}): Node => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(admin, name, options).token, name });
		const node = { ...joined, name };
		beat(node);
		return node;
	};
	return {
		core,
		beat,
		enrol,
		tick: (ms: number) => {
			clock += ms;
		},
		now: () => clock,
	};
}

describe('maintenance mode (D452)', () => {
	let f: ReturnType<typeof fleet>;
	beforeEach(() => {
		f = fleet();
	});

	test('set, shown on the node, audited, and cleared', () => {
		const a = f.enrol('a');
		expect(() => f.core.nodes.setMaintenance(member, a.nodeId, { reason: 'x' })).toThrow();
		const until = new Date(f.now() + 3_600_000).toISOString();
		const view = f.core.nodes.setMaintenance(admin, a.nodeId, { reason: 'kernel upgrade', until });
		expect(view.maintenance).toMatchObject({ reason: 'kernel upgrade', until, by: 'user_1' });
		// Maintenance is not drain: the node keeps its status and its work.
		expect(view.status).toBe('online');
		const cleared = f.core.nodes.clearMaintenance(admin, a.nodeId);
		expect(cleared.maintenance).toBeNull();
		const actions = f.core.ctx.sqlite
			.query<{ action: string }, []>("SELECT action FROM audit_log WHERE action LIKE 'node.maintenance%' ORDER BY created_at")
			.all()
			.map((row) => row.action);
		expect(actions).toEqual(['node.maintenance', 'node.maintenance_end']);
	});

	test('alerts are suppressed while it lasts, and it ends by itself at its end time', () => {
		const a = f.enrol('a');
		f.core.nodes.setMaintenance(admin, a.nodeId, { reason: 'moving racks', until: new Date(f.now() + 600_000).toISOString() });
		// No heartbeat for five minutes: a node in maintenance is not reported unhealthy.
		f.tick(300_000);
		f.core.nodes.markStale();
		expect(f.core.nodes.unhealthy().map((node) => node.nodeId)).not.toContain(a.nodeId);
		// Past its end time it ends on the next sweep, and the node is reported again.
		f.tick(600_000);
		f.core.nodes.markStale();
		expect(f.core.nodes.get(a.nodeId).maintenance).toBeNull();
		expect(f.core.nodes.unhealthy().map((node) => node.nodeId)).toContain(a.nodeId);
	});

	test('a fleet rollout skips a node in maintenance', () => {
		f.enrol('a');
		const b = f.enrol('b');
		f.core.nodes.setMaintenance(admin, b.nodeId, { reason: 'disk swap' });
		const rollout = f.core.nodeRollouts.start(admin, { strategy: 'rolling', soakSeconds: 0 });
		const entry = rollout.nodes.find((node) => node.nodeId === b.nodeId)!;
		expect(entry.state).toBe('skipped');
		expect(entry.error).toContain('maintenance (disk swap)');
	});
});

describe('labels and taints at join (D454)', () => {
	test('the join token carries them; the node reports them', () => {
		const f = fleet();
		const node = f.enrol('gpu', { labels: { tier: 'gpu' }, taints: [{ key: 'gpu', value: 'true', effect: 'NoSchedule' }] });
		const view = f.core.nodes.get(node.nodeId);
		expect(view.labels).toMatchObject({ tier: 'gpu' });
		expect(view.taints).toEqual([{ key: 'gpu', value: 'true', effect: 'NoSchedule' }]);
		// The dashboard edits them afterwards like labels.
		expect(f.core.nodes.update(admin, node.nodeId, { taints: [] }).taints).toEqual([]);
	});

	test('reserved yoal.io/ labels are refused on the token', () => {
		const f = fleet();
		expect(() => f.core.nodes.createJoinToken(admin, 'x', { labels: { 'yoal.io/arch': 'arm64' } })).toThrow();
	});
});

describe('platform rollback (D450)', () => {
	let f: ReturnType<typeof fleet>;
	beforeEach(() => {
		f = fleet();
	});
	const facts = { runningVersion: '0.9.0', previousVersion: '0.8.0' };

	test('handed to the control node through desired state, reported back, settled by the release', async () => {
		const edge = f.enrol('edge');
		const view = f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, facts);
		expect(view).toMatchObject({ state: 'requested', fromVersion: '0.9.0', toVersion: '0.8.0', database: 'keep', nodeId: edge.nodeId });
		const task = (await f.core.nodes.desiredState(edge.token)).controlRollback;
		expect(task).toEqual({ generation: 1, toVersion: '0.8.0', database: 'keep' });
		// A second request while one is open is refused.
		expect(() => f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, facts)).toThrow(/already/);

		f.beat(edge, { controlRollbackResult: { generation: 1, started: true } });
		expect(f.core.platformRollbacks.current(admin, facts)?.state).toBe('started');
		expect((await f.core.nodes.desiredState(edge.token)).controlRollback).toBeUndefined();
		// The previous release answers: done.
		expect(f.core.platformRollbacks.current(admin, { runningVersion: '0.8.0', previousVersion: '0.9.0' })?.state).toBe('done');
		const audit = f.core.ctx.sqlite
			.query<{ action: string }, []>("SELECT action FROM audit_log WHERE action LIKE 'platform.rollback%' ORDER BY created_at")
			.all()
			.map((row) => row.action);
		expect(audit).toEqual(['platform.rollback', 'platform.rollback_started']);
	});

	test('refusals: wrong version, no previous release, an agent without the capability, a non-admin', () => {
		const edge = f.enrol('edge');
		expect(() => f.core.platformRollbacks.request(admin, { toVersion: '0.7.0' }, facts)).toThrow(/previous release on this host is 0.8.0/);
		expect(() => f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, { runningVersion: '0.9.0', previousVersion: null })).toThrow(
			/no previous release/,
		);
		expect(() => f.core.platformRollbacks.request(member, { toVersion: '0.8.0' }, facts)).toThrow();
		f.beat(edge, { capabilities: ['node-update'] });
		expect(f.core.platformRollbacks.target()).toMatchObject({ capable: false });
		expect(() => f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, facts)).toThrow(/yoal-update-self rollback/);
	});

	test('a node that refuses fails the request; one never picked up fails after the pickup window', () => {
		const edge = f.enrol('edge');
		f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, facts);
		f.beat(edge, { controlRollbackResult: { generation: 1, started: false, error: 'not a release host' } });
		expect(f.core.platformRollbacks.current(admin, facts)).toMatchObject({ state: 'failed', error: 'not a release host' });

		f.tick(1_000);
		f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, facts);
		f.tick(PLATFORM_ROLLBACK_PICKUP_MS + 1_000);
		expect(f.core.platformRollbacks.current(admin, facts)).toMatchObject({ state: 'failed', error: expect.stringContaining('10 minutes') });
	});

	test('holds a fleet rollout in progress: the wave in flight finishes, the next one waits for a resume', async () => {
		const edge = f.enrol('edge');
		const b = f.enrol('b');
		const started = f.core.nodeRollouts.start(admin, { strategy: 'rolling', soakSeconds: 0 });
		// The edge (ingress) goes last, so b is the wave in flight.
		expect((await f.core.nodes.desiredState(b.token)).nodeUpdate).toMatchObject({ version: '0.9.0' });
		const view = f.core.platformRollbacks.request(admin, { toVersion: '0.8.0' }, facts);
		expect(view.pausedRolloutId).toBe(started.id);
		expect(f.core.nodeRollouts.active(admin)).toMatchObject({ status: 'running', holdReason: expect.stringContaining('platform rollback to 0.8.0') });

		// b finishes installing; the rollout pauses instead of starting the edge's wave.
		f.beat(b, { agentVersion: '0.9.0' });
		for (let i = 0; i < 5; i++) {
			f.tick(10_000);
			f.beat(b, { agentVersion: '0.9.0' });
			f.beat(edge);
			f.core.ctx.flows.drive();
		}
		const held = f.core.nodeRollouts.active(admin)!;
		expect(held).toMatchObject({ status: 'paused', currentWave: 1 });
		expect(held.detail).toContain('Paused before wave 2');
		expect((await f.core.nodes.desiredState(edge.token)).nodeUpdate).toBeNull();

		const resumed = f.core.nodeRollouts.resume(admin, held.id);
		expect(resumed).toMatchObject({ status: 'running', currentWave: 1 });
		expect(resumed.holdReason ?? null).toBeNull();
	});
});

describe('HA post-apply verification (D451)', () => {
	const facts = (overrides: Partial<HaVerifyFacts> = {}): HaVerifyFacts => ({
		now: 100_000,
		baseline: 5,
		nodes: [{ id: 'n1', name: 'a', status: 'online', lastHeartbeatAt: 99_000, actualStateVersion: 5, maintenance: false }],
		selfUpdate: { status: 'pass', detail: 'ok' },
		standbyExpected: false,
		standbys: [],
		...overrides,
	});

	test('passes when every online node reconciled, the updater works and no standby is expected', () => {
		const checks = evaluateHaVerify(facts());
		expect(checks.map((check) => [check.id, check.status])).toEqual([
			['reconcile', 'pass'],
			['self-update', 'pass'],
			['standby-heartbeat', 'skip'],
		]);
		expect(haVerifyOutcome(checks, 100_000, 200_000)).toBe('passed');
	});

	test('waits for a node behind the baseline, but not for one in maintenance', () => {
		const behind = { id: 'n2', name: 'b', status: 'online', lastHeartbeatAt: 99_000, actualStateVersion: 4, maintenance: false };
		const waiting = evaluateHaVerify(facts({ nodes: [...facts().nodes, behind] }));
		expect(waiting[0]).toMatchObject({ status: 'pending', detail: expect.stringContaining('b (v4)') });
		expect(haVerifyOutcome(waiting, 100_000, 200_000)).toBe('running');
		expect(haVerifyOutcome(waiting, 200_000, 200_000)).toBe('failed');
		expect(evaluateHaVerify(facts({ nodes: [...facts().nodes, { ...behind, maintenance: true }] }))[0]!.status).toBe('pass');
	});

	test('a broken updater fails at once; an expected standby must have reported within a minute', () => {
		expect(haVerifyOutcome(evaluateHaVerify(facts({ selfUpdate: { status: 'fail', detail: 'no path unit' } })), 0, 1)).toBe('failed');
		const stale = evaluateHaVerify(facts({ standbyExpected: true, standbys: [{ nodeId: 'n2', name: 'b', updatedAt: 10_000 }] }));
		expect(stale[2]).toMatchObject({ status: 'pending', detail: 'Last standby report 90 s ago.' });
		const fresh = evaluateHaVerify(facts({ standbyExpected: true, standbys: [{ nodeId: 'n2', name: 'b', updatedAt: 95_000 }] }));
		expect(fresh[2]!.status).toBe('pass');
	});

	test('a run times out into a failure that can be reverted once', () => {
		const f = fleet();
		const node = f.enrol('a');
		const run = f.core.haVerify.start(admin, { kind: 'flags', set: {}, unset: ['YOAL_FEATURE_CONTROL_STANDBY'], summary: 'Turn off CONTROL_STANDBY.' });
		expect(run.state).toBe('running');
		const probe = { status: 'pass' as const, detail: 'ok' };
		// The node has not applied the bumped state yet.
		f.core.nodes.heartbeat(node.token, {
			nodeId: node.nodeId,
			agentVersion: '0.8.0',
			actualStateVersion: 0,
			status: 'online',
			caddyOk: true,
			releases: [],
		});
		expect(f.core.haVerify.latest(admin, probe)?.state).toBe('running');
		f.tick(4 * 60_000);
		f.beat(node, { actualStateVersion: 0 });
		const failed = f.core.haVerify.latest(admin, probe)!;
		expect(failed).toMatchObject({ state: 'failed', canRevert: true });
		expect(failed.checks[0]!.detail).toStartWith('Timed out:');
		expect(() => f.core.haVerify.revert(member, run.id)).toThrow();
		const revert = f.core.haVerify.revert(admin, run.id);
		expect(revert).toMatchObject({ kind: 'flags', unset: ['YOAL_FEATURE_CONTROL_STANDBY'] });
		f.core.haVerify.markReverted(admin, run.id);
		expect(f.core.haVerify.latest(admin, probe)?.state).toBe('reverted');
		expect(() => f.core.haVerify.revert(admin, run.id)).toThrow(/already/);
	});

	test('a run passes once the fleet applies the new state', () => {
		const f = fleet();
		const node = f.enrol('a');
		f.core.haVerify.start(admin, { kind: 'profile', cluster: {}, summary: 'x' });
		f.beat(node);
		expect(f.core.haVerify.latest(admin, { status: 'skip', detail: 'dev' })).toMatchObject({ state: 'passed', canRevert: false });
	});
});
