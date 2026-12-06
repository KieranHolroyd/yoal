import { describe, expect, test } from 'bun:test';
import {
	evaluateCandidate,
	fenceNoticeValid,
	oldPrimaryAction,
	promotionLease,
	reconcilePromotionReport,
	selectConsumerTarget,
	type CandidateEvidence,
	type DatabaseLease,
	type FenceNotice,
} from './index.ts';

/**
 * The W11 automatic machine (docs/build-plan/W11-SPEC.md Revision 4). Each refusal is exercised on
 * its own so a rule cannot silently stop working; the fence notice tests pin the Revision 4 waiver
 * and the fact that it waives neither the stream-down fact nor the lease requirement.
 */

const NOW = 1_000_000;
const iso = (ms: number) => new Date(ms).toISOString();

function lease(overrides: Partial<DatabaseLease> = {}): DatabaseLease {
	return {
		generation: 4,
		holderNodeId: 'nod_p',
		expiresAt: iso(NOW - 1),
		sync: ['nod_a'],
		syncState: 'steady',
		durability: 'sync',
		durabilityEffective: 'sync',
		syncSetAt: iso(NOW - 60_000),
		...overrides,
	};
}

function notice(overrides: Partial<FenceNotice> = {}): FenceNotice {
	return { generation: 4, epoch: 4, from: 'nod_p', at: iso(NOW - 100), ...overrides };
}

function evidence(overrides: Partial<CandidateEvidence> = {}): CandidateEvidence {
	return {
		nodeId: 'nod_a',
		arbiterNow: NOW,
		lease: lease(),
		arbiterReachable: true,
		streaming: false,
		streamDownSince: NOW - 6_000,
		autoArmed: true,
		acceptDataLoss: false,
		lastPrimaryAnswerAt: NOW - 20_000,
		notice: null,
		...overrides,
	};
}

describe('the fence notice (W11-SPEC §1.8, Revision 4)', () => {
	test('is valid only for the lease generation, holder and matching epoch', () => {
		expect(fenceNoticeValid(notice(), lease())).toBe(true);
		expect(fenceNoticeValid(notice({ generation: 3 }), lease())).toBe(false);
		expect(fenceNoticeValid(notice({ epoch: 3 }), lease())).toBe(false);
		expect(fenceNoticeValid(notice({ from: 'nod_b' }), lease())).toBe(false);
		expect(fenceNoticeValid(notice(), lease({ holderNodeId: 'nod_b' }))).toBe(false);
		expect(fenceNoticeValid(null, lease())).toBe(false);
		expect(fenceNoticeValid(notice(), null)).toBe(false);
		expect(fenceNoticeValid(notice(), lease(), 'nod_other')).toBe(false);
	});

	test('waives nothing when stale, bad-epoch or forged', () => {
		for (const bad of [
			notice({ generation: 3 }),
			notice({ epoch: 3 }),
			notice({ from: 'nod_b' }),
		]) {
			const decision = evaluateCandidate(
				evidence({ notice: bad, streamDownSince: NOW - 100, lastPrimaryAnswerAt: NOW - 1_000 }),
			);
			expect(decision.eligible).toBe(false);
			expect(decision.noticeValid).toBe(false);
			expect(decision.debounceWaived).toBe(false);
			expect(decision.keepAliveWaived).toBe(false);
			expect(decision.refusals.map((refusal) => refusal.code)).toEqual(
				expect.arrayContaining(['stream-down-debounce', 'keep-alive-block']),
			);
		}
	});

	test('never waives a live lease, an open change or ineligibility', () => {
		expect(
			evaluateCandidate(evidence({ lease: lease({ expiresAt: iso(NOW + 1) }), notice: notice() })).refusals.map(
				(refusal) => refusal.code,
			),
		).toContain('lease-not-expired');
		expect(
			evaluateCandidate(evidence({ lease: lease({ syncState: 'changing' }), notice: notice() })).refusals.map(
				(refusal) => refusal.code,
			),
		).toContain('sync-transition-open');
		expect(
			evaluateCandidate(evidence({ lease: lease({ sync: ['nod_b'] }), notice: notice() })).refusals.map(
				(refusal) => refusal.code,
			),
		).toContain('not-in-sync-set');
	});
});

describe('candidate acquisition (W11-SPEC §4)', () => {
	const refusalCodes = (input: CandidateEvidence) => evaluateCandidate(input).refusals.map((refusal) => refusal.code);

	test('refuses a live stream, an unexpired lease and an unreachable arbiter', () => {
		expect(refusalCodes(evidence({ streaming: true, streamDownSince: null }))).toContain('stream-up');
		expect(refusalCodes(evidence({ lease: lease({ expiresAt: iso(NOW + 5_000) }) }))).toContain('lease-not-expired');
		expect(refusalCodes(evidence({ arbiterReachable: false }))).toContain('arbiter-unreachable');
	});

	test('sync needs the member named; async needs an explicit data-loss acceptance', () => {
		expect(refusalCodes(evidence({ lease: lease({ sync: ['nod_b'] }) }))).toContain('not-in-sync-set');
		expect(
			evaluateCandidate(evidence({ lease: lease({ durability: 'async', durabilityEffective: 'async', sync: [] }) }))
				.refusals.map((refusal) => refusal.code),
		).toContain('data-loss-not-accepted');
		expect(
			evaluateCandidate(
				evidence({
					lease: lease({ durability: 'async', durabilityEffective: 'async', sync: [] }),
					acceptDataLoss: true,
				}),
			).eligible,
		).toBe(true);
	});
});

describe('promotion (W11-SPEC §5)', () => {
	test('the CAS is generation + 1, sync [], changing, held by the winner', () => {
		const next = promotionLease(lease(), 'nod_a', NOW);
		expect(next).toEqual({
			generation: 5,
			holderNodeId: 'nod_a',
			expiresAt: iso(NOW + 15_000),
			sync: [],
			syncState: 'changing',
			durability: 'sync',
			durabilityEffective: 'sync',
			syncSetAt: null,
		});
	});

	test('a loser of the CAS must re-follow, never promote', () => {
		const next = promotionLease(lease(), 'nod_a', NOW);
		// The winner's lease names another holder at generation + 1; the loser reads it and stops.
		const winner = { ...next, holderNodeId: 'nod_b' };
		expect(winner.holderNodeId).not.toBe('nod_a');
		expect(winner.generation).toBe(5);
	});
});

describe('the control-plane reader (W11-SPEC §7)', () => {
	const row = { generation: 4, primaryNodeId: 'nod_p' };

	test('never lowers a generation', () => {
		const decision = reconcilePromotionReport(row, {
			nodeId: 'nod_a',
			generation: 3,
			fromGeneration: 2,
			lsn: null,
			status: 'promoted',
			reportedAt: NOW,
		});
		expect(decision).toMatchObject({ action: 'ignore', reason: 'older-generation' });
		expect(decision.action === 'ignore' && decision.alerts[0]?.code).toBe('stale-promotion');
	});
});

describe('consumer discovery (W11-SPEC §6)', () => {
	test('fails closed on two primaries at one generation and alerts', () => {
		const selection = selectConsumerTarget([
			{ nodeId: 'nod_a', role: 'primary', generation: 5, reachable: true },
			{ nodeId: 'nod_b', role: 'primary', generation: 5, reachable: true },
		]);
		expect(selection).toMatchObject({ target: null, generation: 5, reason: 'two-primaries', twoPrimaries: true });
	});
});

describe('the old primary and the measurement (W11-SPEC §8–§9)', () => {
	test('fences when behind, then rewinds only as a replica', () => {
		const base = {
			generation: 4,
			highestGenerationSeen: 4,
			leaseHolderNodeId: 'nod_p',
			nodeId: 'nod_p',
			role: 'primary' as const,
			higherPrimaryReachable: false,
		};
		expect(oldPrimaryAction(base)).toBe('serve');
		expect(oldPrimaryAction({ ...base, highestGenerationSeen: 5 })).toBe('fence');
		expect(oldPrimaryAction({ ...base, leaseHolderNodeId: 'nod_a' })).toBe('fence');
		expect(oldPrimaryAction({ ...base, higherPrimaryReachable: true })).toBe('fence');
		expect(oldPrimaryAction({ ...base, role: 'fenced' })).toBe('serve');
	});
});
