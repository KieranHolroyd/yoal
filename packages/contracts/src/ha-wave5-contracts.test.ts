import { describe, expect, test } from 'bun:test';
import { OPT_IN_FEATURES } from './features.ts';
import { HA_CHECK_PLANE, summarizeHaChecksForPlanes, type HaCheck } from './ha-check.ts';
import {
	HA_CONTROL_PLANE_FLAGS,
	HA_INIT_FLAGS,
	HA_WORKLOADS_FLAGS,
	haInitPlan,
	haInitPlanesPlan,
	resolveHaInitTarget,
} from './ha-init.ts';

/** Wave 5 foundation contracts & Three-Plane HA split (HA-PLAN H26/H27; HA-PLANES H29–H34). */

describe('ha init profile and plane plans', () => {
	test('every flag ha init manages is a registered opt-in flag', () => {
		for (const name of HA_INIT_FLAGS) expect(OPT_IN_FEATURES.has(name)).toBe(true);
	});

	test('default ha plan enables Workloads + Agent HA and keeps Control Plane single without CONTROL_STANDBY or DB_AUTO_PROMOTE', () => {
		const plan = haInitPlan('ha');
		expect(plan.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(plan.targetedPlanes).toEqual(['workloads', 'agent']);
		const flagNames = plan.flags.map((flag) => flag.name);
		expect(flagNames).not.toContain('CONTROL_STANDBY');
		expect(flagNames).not.toContain('DB_AUTO_PROMOTE');
		expect(flagNames).toContain('INGRESS_SET');
		expect(flagNames).toContain('ENDPOINTS_GATEWAY');
		expect(plan.preflight).not.toContain('control-nodes');
		expect(plan.preflight).not.toContain('control-zones');
		expect(plan.preflight).not.toContain('arbiter-conditional-writes');
		expect(plan.preflight).not.toContain('flags-consistent');
	});

	test('upgrading only Control Plane to ha requires only CONTROL_STANDBY and control-plane checks', () => {
		const current = { workloads: 'ha' as const, agent: 'ha' as const, controlPlane: 'single' as const };
		const target = resolveHaInitTarget({ planes: { controlPlane: 'ha' } }, current);
		const plan = haInitPlanesPlan(target.planes, {}, {
			currentPlanes: current,
			targetedPlanes: target.targetedPlanes,
		});
		expect(plan.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'ha' });
		expect(plan.questions).toEqual([]);
		expect(plan.flags.map((flag) => flag.name)).toEqual([...HA_CONTROL_PLANE_FLAGS]);
		expect(plan.preflight).toEqual([
			'control-nodes',
			'control-zones',
			'arbiter-conditional-writes',
			'flags-consistent',
		]);
		expect(plan.cluster.steering).toBeUndefined();
	});

	test('returning only Control Plane to single leaves Workloads HA flags and settings intact', () => {
		const current = { workloads: 'ha' as const, agent: 'ha' as const, controlPlane: 'ha' as const };
		const target = resolveHaInitTarget({ planes: { controlPlane: 'single' } }, current);
		const plan = haInitPlanesPlan(target.planes, {}, {
			currentPlanes: current,
			targetedPlanes: target.targetedPlanes,
			appliedByPlane: {
				workloads: {
					mode: 'ha',
					flags: HA_WORKLOADS_FLAGS.filter((name) => name !== 'REGIONS'),
					settings: [{ path: 'steering.driver', previous: 'direct' }],
				},
				agent: { mode: 'ha', flags: [], settings: [] },
				controlPlane: { mode: 'ha', flags: ['CONTROL_STANDBY'], settings: [] },
			},
		});
		expect(plan.planes).toEqual({ workloads: 'ha', agent: 'ha', controlPlane: 'single' });
		expect(plan.turningOff).toEqual(['controlPlane']);
		expect(plan.flags).toEqual([
			expect.objectContaining({ name: 'CONTROL_STANDBY', value: false, plane: 'controlPlane' }),
		]);
		expect(plan.cluster.steering).toBeUndefined();
		expect(plan.cluster.ha?.appliedByPlane?.workloads?.mode).toBe('ha');
		expect(plan.cluster.ha?.appliedByPlane?.controlPlane).toBeNull();
	});

	test('summarizeHaChecksForPlanes isolates control-plane failures when controlPlane is single', () => {
		const pass = (id: HaCheck['id']): HaCheck => ({
			id,
			plane: HA_CHECK_PLANE[id],
			title: id,
			status: 'pass',
			evidence: ['ok'],
			fix: null,
			subject: null,
		});
		const fail = (id: HaCheck['id']): HaCheck => ({
			id,
			plane: HA_CHECK_PLANE[id],
			title: id,
			status: 'fail',
			evidence: ['failed'],
			fix: { kind: 'manual', value: 'fix' },
			subject: null,
		});
		const checks: HaCheck[] = [
			pass('nodes'),
			pass('zones'),
			pass('overlay-links'),
			pass('certificates'),
			pass('steering'),
			pass('backups'),
			pass('headroom'),
			pass('platform-store'),
			pass('registry-storage'),
			pass('node-capabilities'),
			pass('clocks'),
			pass('agent-dataplane'),
			pass('agent-cache'),
			// Control-plane checks failing should NOT block Workloads + Agent HA while controlPlane is single.
			fail('control-nodes'),
			fail('arbiter-conditional-writes'),
		];
		const singleCp = summarizeHaChecksForPlanes({ workloads: 'ha', agent: 'ha', controlPlane: 'single' }, checks);
		expect(singleCp.ok).toBe(true);
		expect(singleCp.planeSummaries.workloads.ok).toBe(true);
		expect(singleCp.planeSummaries.agent.ok).toBe(true);
		expect(singleCp.planeSummaries.controlPlane.ok).toBe(true);

		const haCp = summarizeHaChecksForPlanes({ workloads: 'ha', agent: 'ha', controlPlane: 'ha' }, checks);
		expect(haCp.ok).toBe(false);
		expect(haCp.planeSummaries.workloads.ok).toBe(true);
		expect(haCp.planeSummaries.controlPlane.ok).toBe(false);
	});
});
