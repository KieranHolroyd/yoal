import { describe, expect, test } from 'bun:test';
import { ApiClient } from './api.ts';
import { ApiError } from './errors.ts';
import { formatInitPlan, type HaInitPlanView } from './ha-checks.ts';
import { blockersAfterFlags, flagFallbackReason, isFlagFallback, waitForFeatures } from './ha-init-flags.ts';
import { enrolCommandLine, formatEnrol, parseEnrolZone } from './commands/nodes.ts';

const FLAG = { name: 'INGRESS_SET', value: true, plane: 'workloads', env: 'YOAL_FEATURE_INGRESS_SET=1' };

function planView(overrides: Partial<HaInitPlanView> = {}): HaInitPlanView {
	return {
		plan: {
			profile: 'ha',
			planes: { workloads: 'ha', agent: 'ha', controlPlane: 'single' },
			questions: [],
			unanswered: [],
			flags: [FLAG],
			settings: [{ path: 'ha.planes.workloads', value: 'ha' }],
			standbyRegion: null,
			preflight: [],
			envLines: [FLAG.env],
			notes: [],
		},
		flagsToChange: [FLAG],
		settingsToChange: [{ path: 'ha.planes.workloads', value: 'ha' }],
		preflight: { ok: false, counts: { pass: 1, warn: 0, fail: 1, skip: 0 }, checks: [] } as never,
		ready: false,
		blockers: [`Turn on ${FLAG.env} (Platform → Environment → Switches, or the setup's Turn on step).`],
		...overrides,
	} as HaInitPlanView;
}

const apiError = (status: number, code: string, message = 'refused') =>
	new ApiError(`POST /api/v1/ha/apply-flags failed (${status}): ${message}`, { status, method: 'POST', url: 'https://x/api', code });

describe('ha init one pass (D301)', () => {
	test('the flags blocker and checks fixed by its lines do not count; anything else still blocks', () => {
		expect(blockersAfterFlags(planView())).toEqual([]);
		const fixedByFlag = `Ingress set: ${FLAG.env}`;
		expect(blockersAfterFlags(planView({ blockers: [...planView().blockers, fixedByFlag] }))).toEqual([]);
		const zones = 'Zones: two zones needed';
		expect(blockersAfterFlags(planView({ blockers: [...planView().blockers, zones] }))).toEqual([zones]);
		// With no flags to change, every blocker stands.
		expect(blockersAfterFlags(planView({ flagsToChange: [], blockers: [zones] }))).toEqual([zones]);
	});

	test('not the owner, no helper, several control hosts or an older control plane fall back to printing the lines', () => {
		expect(isFlagFallback(apiError(403, 'not-owner'))).toBe(true);
		expect(isFlagFallback(apiError(409, 'helper-unavailable'))).toBe(true);
		expect(isFlagFallback(apiError(409, 'multiple-control-hosts'))).toBe(true);
		expect(isFlagFallback(apiError(404, 'not_found'))).toBe(true);
		expect(isFlagFallback(apiError(409, 'arbiter'))).toBe(false);
		expect(isFlagFallback(apiError(409, 'in-flight'))).toBe(false);
		expect(isFlagFallback(new Error('boom'))).toBe(false);
		expect(flagFallbackReason(apiError(409, 'multiple-control-hosts', 'This install has 2 control-plane hosts.'))).toBe(
			'This install has 2 control-plane hosts.',
		);
	});

	test('waits through the restart until /readyz answers and the plan has no flags left', async () => {
		let clock = 0;
		const seen: string[] = [];
		const states = ['down', 'old', 'down', 'new'];
		let index = 0;
		const result = await waitForFeatures({
			readyz: async () => states[index] !== 'down',
			plan: async () => {
				seen.push(states[index]!);
				return { view: planView(states[index] === 'new' ? { flagsToChange: [], blockers: [] } : {}), raw: { state: states[index] } };
			},
			sleep: async (ms) => {
				clock += ms;
				index = Math.min(index + 1, states.length - 1);
			},
			now: () => clock,
			intervalMs: 1_000,
			timeoutMs: 60_000,
		});
		expect(result.ok).toBe(true);
		expect(seen).toEqual(['old', 'new']);
		if (result.ok) expect(result.raw).toEqual({ state: 'new' });
	});

	test('times out when the helper reverted (the plan never changes), with the last plan and error', async () => {
		let clock = 0;
		let calls = 0;
		const result = await waitForFeatures({
			readyz: async () => true,
			plan: async () => {
				calls += 1;
				if (calls === 2) throw new Error('connection reset');
				return { view: planView(), raw: null };
			},
			sleep: async (ms) => {
				clock += ms;
			},
			now: () => clock,
			intervalMs: 10_000,
			timeoutMs: 30_000,
		});
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.lastView?.flagsToChange).toHaveLength(1);
			expect(result.lastError).toBeNull();
		}
	});

	test('the plan reads as "ha init sets these" only when this run sets them; the fallback text is unchanged', () => {
		const sets = formatInitPlan(planView(), { setsFlags: true });
		expect(sets).toContain('ha init has the control plane set them and restart');
		expect(sets).toContain('Ready to apply once the flags are on.');
		expect(sets).not.toContain('Refused until:');
		const printed = formatInitPlan(planView());
		expect(printed).toContain('Flags (yoal.env on every control-plane host; ha init never writes them):');
		expect(printed).toContain(`${FLAG.env}   ← change this, then restart`);
		expect(printed).toContain('Refused until:');
	});

	test('ApiClient.applyHaFlags posts the plan input and surfaces the refusal code', async () => {
		let body: unknown;
		const server = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (request) => {
				const url = new URL(request.url);
				if (url.pathname === '/readyz') return new Response('{}', { status: 503 });
				body = await request.json();
				return Response.json({ error: 'not-owner', message: 'Only the owner can change email, backup and alert settings.' }, { status: 403 });
			},
		});
		try {
			const client = new ApiClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: 'sk_test' });
			const error = await client.applyHaFlags({ profile: 'ha', answers: { steering: 'direct' } }).catch((cause) => cause);
			expect(body).toEqual({ profile: 'ha', answers: { steering: 'direct' } });
			expect(isFlagFallback(error)).toBe(true);
			expect((error as ApiError).code).toBe('not-owner');
			expect(await client.readyz()).toBe(false);
		} finally {
			server.stop(true);
		}
	});
});

describe('yoal nodes enrol (D302)', () => {
	test('one line with --zone and --roles; the roles are the token\'s, as the server answered', () => {
		expect(enrolCommandLine('https://control.test/', 'n2', ['ingress', 'compute', 'data'], 'zone-b')).toBe(
			'curl -fsSL https://control.test/install/node.sh -o node.sh && sudo sh node.sh --token-file <file> --name n2 --zone zone-b --roles ingress,compute,data',
		);
		expect(enrolCommandLine('https://control.test', null, [])).toBe(
			'curl -fsSL https://control.test/install/node.sh -o node.sh && sudo sh node.sh --token-file <file> --name <name>',
		);
		const ha = formatEnrol('https://control.test', { token: 't', expiresAt: 'later', roles: ['ingress', 'compute', 'data'], fleetHa: true }, 'n3', null);
		expect(ha.out).toContain('--roles ingress,compute,data');
		expect(ha.warning).toContain('zone "default"');
		expect(formatEnrol('https://control.test', { token: 't', expiresAt: 'later', roles: [], fleetHa: true }, 'n3', 'zone-c').warning).toBeNull();
		expect(formatEnrol('https://control.test', { token: 't', expiresAt: 'later', roles: [], fleetHa: false }, 'n3', null).warning).toBeNull();
	});

	test('--zone is checked as the control plane checks it', () => {
		expect(parseEnrolZone(undefined)).toBeNull();
		expect(parseEnrolZone('  ')).toBeNull();
		expect(parseEnrolZone('uksouth-2')).toBe('uksouth-2');
		expect(() => parseEnrolZone('UK South')).toThrow(/--zone/);
		expect(() => parseEnrolZone('a'.repeat(33))).toThrow(/--zone/);
	});
});
