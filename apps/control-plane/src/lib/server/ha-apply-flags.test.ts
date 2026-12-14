import { beforeEach, describe, expect, mock, test } from 'bun:test';
import type { Principal } from '@yoal/contracts';
import { CoreError } from '@yoal/core';
import { principalStub } from './principal-stub.test-support';

// `version.ts` reads the build-time constant at module load, and only Vite defines it. Set it
// before anything that imports it, so the file also runs from the repository root as CI does.
(globalThis as { __YOAL_VERSION__?: string }).__YOAL_VERSION__ ??= '0.0.0';
const realPlatformConfig = await import('./platform-config.ts');

/**
 * `POST /api/v1/ha/apply-flags` (D301) against a fake `core` and settings helper: the dashboard's
 * owner gate and helper rules, the refusal codes `yoal ha init` falls back on, and the one queued
 * Platform → Environment → Switches `configure` request with exactly the plan's flag keys.
 */

const FLAG = { name: 'INGRESS_SET', value: true, plane: 'workloads', env: 'YOAL_FEATURE_INGRESS_SET=1' };
const STANDBY = { name: 'CONTROL_STANDBY', value: true, plane: 'controlPlane', env: 'YOAL_FEATURE_CONTROL_STANDBY=1' };

const state = {
	owner: true,
	availability: 'ready' as string,
	inFlight: false,
	controlHosts: 1,
	flagsToChange: [FLAG] as Array<typeof FLAG>,
	arbiter: 'pass',
	planForbidden: false,
	queued: [] as unknown[],
	audits: [] as Array<{ action: string; result: string }>
};

const fakeCore = {
	haInit: {
		plan: () => {
			if (state.planForbidden) throw new CoreError('forbidden', 'High availability is for platform operators and admins.', 403);
			return {
				flagsToChange: state.flagsToChange,
				preflight: { checks: [{ id: 'arbiter-conditional-writes', status: state.arbiter }] }
			};
		}
	},
	haDoctor: { probeArbiter: async () => undefined },
	failover: { status: () => ({ controlPlane: Array.from({ length: state.controlHosts }, (_, index) => ({ nodeId: `n${index}` })) }) },
	ctx: {
		platformIam: { canAdminister: () => state.owner },
		audit: { record: (entry: { action: string; result: string }) => state.audits.push(entry) }
	}
};

mock.module('./core.js', () => ({ core: fakeCore }));
mock.module('./core', () => ({ core: fakeCore }));
// Bun's module mocks are process-wide: every mock here is complete, so later test files still find
// each export (see principal-stub.test-support.ts).
mock.module('./principal', () => principalStub());
mock.module('./principal.js', () => principalStub());
mock.module('./platform-config.js', () => ({
	...realPlatformConfig,
	configAvailability: () => state.availability,
	configInFlight: () => state.inFlight,
	saveConfigLocally: () => [],
	submitConfigRequest: (_principal: Principal, body: unknown) => {
		state.queued.push(body);
		return 'req_1';
	}
}));

const { POST } = await import('../../routes/api/v1/ha/apply-flags/+server.ts');

const owner = { kind: 'user', userId: 'u1', orgId: 'o1', permissions: new Set(['iam:manage-owners']) } as unknown as Principal;
const admin = { kind: 'user', userId: 'u2', orgId: 'o1', permissions: new Set<string>() } as unknown as Principal;

async function call(principal: Principal, body: unknown = { profile: 'ha' }) {
	const request = new Request('https://control.test/api/v1/ha/apply-flags', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body)
	});
	const response = (await POST({ request, locals: { principal } } as never)) as Response;
	return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

beforeEach(() => {
	Object.assign(state, {
		owner: true,
		availability: 'ready',
		inFlight: false,
		controlHosts: 1,
		flagsToChange: [FLAG],
		arbiter: 'pass',
		planForbidden: false,
		queued: [],
		audits: []
	});
	delete process.env.YOAL_FEATURE_INGRESS_SET;
	delete process.env.YOAL_FEATURE_CONTROL_STANDBY;
});

describe('POST /api/v1/ha/apply-flags (D301)', () => {
	test('queues the same configure request as the dashboard Turn on step, audited by key', async () => {
		const result = await call(owner);
		expect(result.status).toBe(202);
		expect(result.body).toMatchObject({ requestId: 'req_1', set: ['YOAL_FEATURE_INGRESS_SET'], unset: [] });
		expect(state.queued).toEqual([{ action: 'configure', section: 'system', set: { YOAL_FEATURE_INGRESS_SET: '1' }, unset: [] }]);
		expect(state.audits).toEqual([expect.objectContaining({ action: 'platform.config', result: 'ok' })]);
	});

	test('a platform admin who does not own the org, or any non-session credential, gets not-owner and nothing is queued', async () => {
		expect(await call(admin)).toMatchObject({ status: 403, body: { error: 'not-owner' } });
		state.owner = false; // D129: an API key fails canAdminister
		expect(await call(owner)).toMatchObject({ status: 403, body: { error: 'not-owner' } });
		expect(state.queued).toEqual([]);
	});

	test('the plan permission is checked before anything else', async () => {
		state.planForbidden = true;
		const result = await call(owner);
		expect(result.status).toBe(403);
		expect(state.queued).toEqual([]);
	});

	test('no helper (dev server, unmanaged, not enabled) and several control hosts are the fallback codes', async () => {
		for (const availability of ['local', 'unmanaged', 'not-enabled']) {
			state.availability = availability;
			expect(await call(owner)).toMatchObject({ status: 409, body: { error: 'helper-unavailable' } });
		}
		state.availability = 'ready';
		state.controlHosts = 2;
		expect(await call(owner)).toMatchObject({ status: 409, body: { error: 'multiple-control-hosts' } });
		expect(state.queued).toEqual([]);
	});

	test('CONTROL_STANDBY waits for the arbiter; a change in flight, nothing to change and an unread yoal.env are refused', async () => {
		state.flagsToChange = [STANDBY];
		state.arbiter = 'skip';
		expect(await call(owner)).toMatchObject({ status: 409, body: { error: 'arbiter' } });
		state.flagsToChange = [FLAG];
		state.inFlight = true;
		expect(await call(owner)).toMatchObject({ status: 409, body: { error: 'in-flight' } });
		state.inFlight = false;
		state.flagsToChange = [];
		expect(await call(owner)).toMatchObject({ status: 400, body: { error: 'nothing-to-change' } });
		state.flagsToChange = [FLAG];
		process.env.YOAL_FEATURE_INGRESS_SET = '1';
		expect(await call(owner)).toMatchObject({ status: 409, body: { error: 'restart-needed' } });
		expect(state.queued).toEqual([]);
	});

	test('the body takes the ha init plan input, never apply', async () => {
		expect((await call(owner, { profile: 'ha', apply: true })).status).toBe(422);
		expect((await call(owner, { answers: {} })).status).toBe(422);
		expect((await call(owner, { planes: { workloads: 'ha' }, answers: { steering: 'external-lb' } })).status).toBe(202);
	});
});
