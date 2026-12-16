import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import { createCore, type Core } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { buildPrincipal } from '../orgs.ts';
import { FLOW_START_VALUES_KEY } from './service.ts';
import { flow } from './types.ts';

/**
 * The flows engine's read and dashboard surface (D466): listing across orgs, the run view's wait
 * fields, what a principal may do to a run, user-startable kinds and retry.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-flows-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const owner = buildPrincipal({ kind: 'user', userId: 'user_owner', orgId: 'org_1', role: 'owner' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_viewer', orgId: 'org_1', role: 'viewer' });
const guest = buildPrincipal({ kind: 'user', userId: 'user_guest', orgId: 'org_1', role: 'guest' });
const other = buildPrincipal({ kind: 'user', userId: 'user_other', orgId: 'org_2', role: 'owner' });
const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_3', role: 'owner', platformAdmin: true });

let core: Core;
let clock = Date.UTC(2026, 11, 15, 12, 0, 0);

beforeEach(() => {
	const opened = createDb({ path: ':memory:' });
	clock = Date.UTC(2026, 11, 15, 12, 0, 0);
	core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.9.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, `objects-${Math.random()}`), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			now: () => clock,
		},
	});
	core.ctx.flows.register<{ id: string }>({
		kind: 'test.hold',
		title: 'Test hold',
		steps: {
			hold: {
				run: () => flow.wait('go', { timeoutMs: 60 * 60_000, detail: 'Waiting for go.' }),
				onSignal: () => flow.succeed(),
			},
		},
		cancel: () => flow.cancel('Stopped.'),
	});
	core.ctx.flows.register<{ id: string }>({
		kind: 'test.flaky',
		title: 'Test flaky',
		steps: {
			work: {
				run: () => {
					throw new Error('node unreachable');
				},
			},
		},
	});
	core.ctx.flows.register<{ target: string }>({
		kind: 'test.startable',
		title: 'Test job',
		steps: {
			work: {
				run: ({ state }) => (state.target === 'bad' ? flow.fail(`Cannot reach ${state.target}.`) : flow.succeed({ ok: true })),
			},
		},
		startable: {
			description: 'Runs a test job against a target.',
			permission: 'project:update',
			readPermission: 'project:read',
			fields: [{ name: 'target', label: 'Target', required: true, placeholder: 'host' }],
			prepare: (values) => {
				if (values.target!.includes(' ')) throw new ValidationError('A target has no spaces.');
				return { key: `target:${values.target}`, input: { target: values.target! } };
			},
		},
	});
});

function hold(orgId: string | null, extra: { subject?: { kind: string; id: string }; key?: string } = {}) {
	return core.ctx.flows.start({
		kind: 'test.hold',
		key: extra.key ?? `k-${Math.random()}`,
		input: { id: 'x' },
		orgId,
		subject: extra.subject ?? null,
		readPermission: 'database:read',
		cancelPermission: 'database:update',
		deadlineAt: clock + 24 * 60 * 60_000,
	}).id;
}

describe('flow run listing', () => {
	test('org members see their org, platform admins see platform runs, and all orgs only when asked', () => {
		const mine = hold('org_1');
		const theirs = hold('org_2');
		const platform = hold(null);

		expect(core.ctx.flows.list(owner).map((run) => run.id)).toEqual([mine]);
		// allOrgs is ignored for anyone who is not a platform admin.
		expect(core.ctx.flows.list(owner, { allOrgs: true }).map((run) => run.id)).toEqual([mine]);
		expect(core.ctx.flows.list(other).map((run) => run.id)).toEqual([theirs]);
		expect(core.ctx.flows.list(admin).map((run) => run.id)).toEqual([platform]);
		expect(new Set(core.ctx.flows.list(admin, { allOrgs: true }).map((run) => run.id))).toEqual(
			new Set([mine, theirs, platform]),
		);
		// The read permission hides a run: a guest has no database:read.
		expect(core.ctx.flows.list(guest)).toEqual([]);
		expect(() => core.ctx.flows.get(guest, mine)).toThrow(NotFoundError);
		expect(() => core.ctx.flows.get(owner, platform)).toThrow(NotFoundError);
		expect(() => core.ctx.flows.get(owner, theirs)).toThrow(NotFoundError);
	});

	test('latestFor finds the newest readable run of a subject', () => {
		const subject = { kind: 'database', id: 'db_1' };
		hold('org_1', { subject });
		clock += 1_000;
		const newer = hold('org_1', { subject });
		hold('org_1', { subject: { kind: 'database', id: 'db_2' } });
		expect(core.ctx.flows.latestFor(owner, subject)?.id).toBe(newer);
		expect(core.ctx.flows.latestFor(owner, subject, 'test.flaky')).toBeNull();
		expect(core.ctx.flows.latestFor(other, subject)).toBeNull();
	});
});

describe('flow run view', () => {
	test('a waiting run explains what it waits for and until when', () => {
		const id = hold('org_1');
		const run = core.ctx.flows.get(owner, id, { steps: true });
		expect(run.status).toBe('waiting');
		expect(run.waitingFor).toBe('go');
		expect(run.waitDeadline).toBe(new Date(clock + 60 * 60_000).toISOString());
		expect(run.deadlineAt).toBe(new Date(clock + 24 * 60 * 60_000).toISOString());
		expect(run.wakeAt).toBeNull();
		expect(run.orgId).toBe('org_1');
		expect(run.cancellable).toBe(true);
		expect(run.steps?.map((step) => step.event)).toEqual(['started', 'wait']);
	});

	test('a step that threw shows when it retries', () => {
		const id = core.ctx.flows.start({ kind: 'test.flaky', key: 'flaky', input: {}, orgId: 'org_1' }).id;
		const run = core.ctx.flows.get(owner, id, { steps: true });
		expect(run.status).toBe('queued');
		expect(run.attempt).toBe(1);
		expect(run.wakeAt).not.toBeNull();
		expect(Date.parse(run.wakeAt!)).toBeGreaterThan(clock);
		expect(run.cancellable).toBe(false);
		expect(run.steps?.at(-1)?.event).toBe('retry');
	});
});

describe('flow run actions', () => {
	test('cancel follows the run’s cancel permission', () => {
		const id = hold('org_1');
		expect(core.ctx.flows.actions(owner, id)).toEqual({ cancel: true, retry: false });
		// A viewer reads the run (database:read) but may not cancel it (database:update).
		expect(core.ctx.flows.actions(viewer, id)).toEqual({ cancel: false, retry: false });
		expect(() => core.ctx.flows.cancel(viewer, id)).toThrow();
		expect(() => core.ctx.flows.actions(other, id)).toThrow(NotFoundError);

		const cancelled = core.ctx.flows.cancel(owner, id);
		expect(cancelled.status).toBe('cancelled');
		expect(cancelled.cancellable).toBe(false);
		expect(core.ctx.flows.actions(owner, id).cancel).toBe(false);
	});

	test('a platform run is cancelled only by a platform admin', () => {
		const id = hold(null);
		expect(() => core.ctx.flows.cancel(owner, id)).toThrow(NotFoundError);
		expect(core.ctx.flows.cancel(admin, id).status).toBe('cancelled');
	});
});

describe('user-startable kinds', () => {
	test('only opted-in kinds are startable, and only with the start permission', () => {
		const kinds = core.ctx.flows.kindViews();
		expect(kinds.find((kind) => kind.kind === 'database.move')?.startable).toBe(false);
		expect(kinds.find((kind) => kind.kind === 'node.rollout')?.startable).toBe(false);
		expect(kinds.find((kind) => kind.kind === 'test.startable')).toEqual({
			kind: 'test.startable',
			title: 'Test job',
			startable: true,
			description: 'Runs a test job against a target.',
			fields: [{ name: 'target', label: 'Target', description: null, placeholder: 'host', required: true }],
		});
		expect(core.ctx.flows.startableKinds(owner).map((kind) => kind.kind)).toEqual(['test.startable']);
		expect(core.ctx.flows.startableKinds(viewer)).toEqual([]);
	});

	test('startAs validates, scopes the run to the caller and refuses internal kinds', () => {
		const run = core.ctx.flows.startAs(owner, 'test.startable', { target: ' web-1 ' });
		expect(run.status).toBe('succeeded');
		expect(run.orgId).toBe('org_1');
		expect(run.createdBy).toBe('user_owner');
		expect(run.result).toEqual({ ok: true });
		expect(() => core.ctx.flows.get(other, run.id)).toThrow(NotFoundError);

		expect(() => core.ctx.flows.startAs(owner, 'test.startable', {})).toThrow('Target is required.');
		expect(() => core.ctx.flows.startAs(owner, 'test.startable', { target: 'a b' })).toThrow(ValidationError);
		expect(() => core.ctx.flows.startAs(viewer, 'test.startable', { target: 'web-1' })).toThrow();
		expect(() => core.ctx.flows.startAs(owner, 'database.move', {})).toThrow(ValidationError);
		expect(() => core.ctx.flows.startAs(owner, 'test.hold', {})).toThrow(ValidationError);
	});

	test('retry starts a failed run again with the same key and input', () => {
		const failed = core.ctx.flows.startAs(owner, 'test.startable', { target: 'bad' });
		expect(failed.status).toBe('failed');
		expect(core.ctx.flows.actions(owner, failed.id)).toEqual({ cancel: false, retry: true });
		expect(core.ctx.flows.actions(viewer, failed.id).retry).toBe(false);
		expect(() => core.ctx.flows.retry(viewer, failed.id)).toThrow(ConflictError);

		const again = core.ctx.flows.retry(owner, failed.id);
		expect(again.id).not.toBe(failed.id);
		expect(again.kind).toBe('test.startable');
		expect(again.status).toBe('failed');
		const keys = core.ctx.sqlite
			.query<{ key: string; state_json: string }, [string, string]>(
				'SELECT key, state_json FROM flow_runs WHERE id IN (?, ?)',
			)
			.all(failed.id, again.id);
		expect(new Set(keys.map((row) => row.key))).toEqual(new Set(['target:bad']));
		for (const row of keys) expect(JSON.parse(row.state_json)[FLOW_START_VALUES_KEY]).toEqual({ target: 'bad' });
	});

	test('retry refuses succeeded runs, internal kinds and runs of other orgs', () => {
		const ok = core.ctx.flows.startAs(owner, 'test.startable', { target: 'web-1' });
		expect(() => core.ctx.flows.retry(owner, ok.id)).toThrow('Only a failed or cancelled');

		const internal = hold('org_1');
		core.ctx.flows.cancel(owner, internal);
		expect(() => core.ctx.flows.retry(owner, internal)).toThrow('cannot be retried here');

		const failed = core.ctx.flows.startAs(other, 'test.startable', { target: 'bad' });
		// A platform admin can read another org's run but not start work in it.
		expect(core.ctx.flows.actions(admin, failed.id).retry).toBe(false);
		expect(() => core.ctx.flows.retry(admin, failed.id)).toThrow('another organisation');
	});
});
