import { describe, expect, test } from 'bun:test';
import { ControlLease, MemoryConditionalStore } from './ha-lease.ts';
import {
	CONTROL_STANDBY_TIMERS,
	ControlStandby,
	evaluatePromotion,
	evaluatePrimaryReadiness,
	type PromotionEvidence,
} from './control-standby.ts';

function readyEvidence(overrides: Partial<PromotionEvidence> = {}): PromotionEvidence {
	return {
		replica: { restored: true, lagSeconds: 0, position: 'ltx:1/0' },
		masterKeyFingerprint: 'aa',
		expectedMasterKeyFingerprint: 'aa',
		configDigest: 'bb',
		expectedConfigDigest: 'bb',
		migrationsApplied: true,
		...overrides,
	};
}

/**
 * One simulated clock for the arbiter and every node, mirroring `ha-lease.test.ts`. Each node has
 * its own store view, so a partition is a per-node fault.
 */
function world() {
	let now = 1_000_000;
	const store = new MemoryConditionalStore(() => now);
	const node = (nodeId: string) => {
		const view = store.view();
		const lease = new ControlLease({ store: view, nodeId, monotonic: () => now, wallClock: () => now });
		return { view, lease };
	};
	return {
		store,
		node,
		advance(ms: number) {
			now += ms;
		},
		get now() {
			return now;
		},
	};
}

function standby(
	lease: ControlLease,
	nodeId: string,
	options: {
		roleHint?: 'primary' | 'standby';
		enrolled?: boolean;
		evidence?: () => PromotionEvidence | Promise<PromotionEvidence>;
		persisted?: number[];
		now: () => number;
		initialEpoch?: number;
	} = { now: Date.now },
) {
	return new ControlStandby({
		lease,
		nodeId,
		roleHint: options.roleHint ?? 'standby',
		enrolled: options.enrolled ?? true,
		initialEpoch: options.initialEpoch,
		evidence: options.evidence ?? (() => readyEvidence()),
		persistEpoch: (epoch) => {
			options.persisted?.push(epoch);
		},
		monotonic: options.now,
		wallClock: () => options.now(),
		autoPromote: true,
	});
}

describe('W9 control-plane machine (W9-SPEC §4)', () => {
	test('a promotion whose post-CAS evidence fails releases the lease and fences', async () => {
		const w = world();
		const a = w.node('a');
		await a.lease.bootstrap(1);
		const b = w.node('b');
		let calls = 0;
		const control = standby(b.lease, 'b', {
			evidence: () => {
				calls += 1;
				// Tick's pre-CAS check passes; the confirmation re-read fails.
				return calls <= 3 ? readyEvidence() : readyEvidence({ expectedConfigDigest: 'cc' });
			},
			now: () => w.now,
		});
		await control.start();
		await control.tick();
		w.advance(CONTROL_STANDBY_TIMERS.takeoverQuietMs + 1_000);
		await control.tick();
		expect(control.snapshot().role).toBe('fenced');
		expect(control.agentGate()?.status).toBe(503);
	});

	test('a stale primary that returns sees the higher epoch, fences and only rejoins as standby', async () => {
		const w = world();
		const a = w.node('a');
		await a.lease.bootstrap(1);
		const controlA = standby(a.lease, 'a', { roleHint: 'primary', now: () => w.now });
		await controlA.start();
		const b = w.node('b');
		const controlB = standby(b.lease, 'b', { now: () => w.now });
		await controlB.start();
		await controlB.tick();

		a.view.partitioned = true;
		for (let i = 0; i < 10; i++) {
			w.advance(5_000);
			await controlA.tick();
			await controlB.tick();
		}
		expect(controlA.snapshot().role).toBe('fenced');
		expect(controlB.snapshot().role).toBe('primary');

		a.view.partitioned = false;
		await controlA.tick();
		expect(controlA.snapshot().role).toBe('standby');
		expect(controlA.agentGate()).not.toBeNull();
		expect(controlA.snapshot().epoch).toBe(2);
		expect(controlA.snapshot().role).not.toBe('primary');
	});

	test('an unverifiable master key, config or replay refuses promotion', () => {
		expect(evaluatePromotion(readyEvidence()).canPromote).toBe(true);
		const cases: Array<[Partial<PromotionEvidence>, RegExp]> = [
			[{ masterKeyFingerprint: null }, /master key is not present/],
			[{ masterKeyFingerprint: 'zz' }, /fingerprint differs/],
			[{ expectedMasterKeyFingerprint: null }, /cannot be verified/],
			[{ configDigest: null }, /config is missing/],
			[{ configDigest: 'zz' }, /config differs/],
			[{ expectedConfigDigest: null }, /config cannot be verified/],
			[{ migrationsApplied: false }, /migrations are not applied/],
			[{ replica: { restored: true, lagSeconds: 7, position: null } }, /7 s behind/],
			[{ replica: { restored: false, lagSeconds: 0, position: null } }, /not restored/],
		];
		for (const [override, reason] of cases) {
			const check = evaluatePromotion(readyEvidence(override));
			expect(check.canPromote).toBe(false);
			expect(check.reasons.join('\n')).toMatch(reason);
		}
		// A primary does not compare a peer's fingerprint; it only needs its own key and schema.
		expect(evaluatePrimaryReadiness(readyEvidence({ expectedMasterKeyFingerprint: null })).ok).toBe(true);
		expect(evaluatePrimaryReadiness(readyEvidence({ masterKeyFingerprint: null })).ok).toBe(false);
	});

	test('fenced/standby write gates refuse writes and allow reads', async () => {
		const w = world();
		const a = w.node('a');
		await a.lease.bootstrap(1);
		const b = w.node('b');
		const control = standby(b.lease, 'b', { now: () => w.now });
		await control.start();
		await control.tick();
		const write = control.writeGate('POST', '/api/v1/projects');
		expect(write?.status).toBe(503);
		expect(write?.headers['x-yoal-role']).toBe('standby');
		expect(control.writeGate('GET', '/api/v1/projects')).toBeNull();
		expect(control.writeGate('GET', '/api/agent/desired-state')).not.toBeNull();
		// The standby's own CAS is the one write it may attempt.
		expect(control.writeGate('POST', '/api/v1/ha/control/promote')).toBeNull();
	});
	test('the original owner, restarted after its lease expired, reclaims it and serves writes again', async () => {
		const w = world();
		await w.node('owner').lease.bootstrap(1);
		w.advance(10 * 60_000);
		const owner = w.node('owner');
		// The install's first control node has no enrolment record, so Promote and the automatic
		// takeover both refuse it; reclaiming its own lease is the only way back.
		const control = standby(owner.lease, 'owner', {
			roleHint: 'primary',
			enrolled: false,
			evidence: () => readyEvidence({ expectedMasterKeyFingerprint: null, expectedConfigDigest: null }),
			now: () => w.now,
		});
		await control.start();
		expect(control.snapshot()).toMatchObject({ role: 'standby', reason: expect.stringContaining('earlier term') });
		expect(control.writeGate('POST', '/settings/domains')?.status).toBe(503);
		expect(control.acceptsSelfUpdate()).toBe(true);
		for (let t = 0; t < CONTROL_STANDBY_TIMERS.takeoverQuietMs + 10_000; t += CONTROL_STANDBY_TIMERS.renewMs) {
			w.advance(CONTROL_STANDBY_TIMERS.renewMs);
			await control.tick();
		}
		expect(control.snapshot()).toMatchObject({ role: 'primary', epoch: 2 });
		expect(control.writeGate('POST', '/settings/domains')).toBeNull();
		expect(control.acceptsSelfUpdate()).toBe(false);
	});

	test('a standby-role process does not reclaim its own expired lease or accept a self-update', async () => {
		const w = world();
		await w.node('b').lease.bootstrap(1);
		w.advance(10 * 60_000);
		const b = w.node('b');
		const control = standby(b.lease, 'b', { now: () => w.now });
		await control.start();
		for (let t = 0; t < CONTROL_STANDBY_TIMERS.takeoverQuietMs + 10_000; t += CONTROL_STANDBY_TIMERS.renewMs) {
			w.advance(CONTROL_STANDBY_TIMERS.renewMs);
			await control.tick();
		}
		expect(control.snapshot().role).toBe('standby');
		expect(control.acceptsSelfUpdate()).toBe(false);
	});

	test('a standby following another holder does not accept a self-update', async () => {
		const w = world();
		await w.node('a').lease.bootstrap(1);
		const b = w.node('b');
		const control = standby(b.lease, 'b', { roleHint: 'primary', now: () => w.now });
		await control.start();
		await control.tick();
		expect(control.snapshot().role).toBe('standby');
		expect(control.acceptsSelfUpdate()).toBe(false);
	});
});
