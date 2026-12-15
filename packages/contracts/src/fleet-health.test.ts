import { describe, expect, test } from 'bun:test';
import { heartbeatSchema } from './agent.ts';
import {
	diffHaRoles,
	edgeFindings,
	edgeStatusSchema,
	haRoleTokens,
	summarizeFleetDoctor,
	type FleetDoctorCheck,
} from './fleet-health.ts';

const NOW = Date.parse('2026-12-15T10:00:00Z');
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

describe('edge status (D442)', () => {
	test('an older agent and an older control plane both keep working', () => {
		const base = { nodeId: 'n', agentVersion: '0.1.0', actualStateVersion: 1, status: 'online', caddyOk: true };
		expect(heartbeatSchema.parse(base).edge).toBeUndefined();
		const parsed = heartbeatSchema.parse({ ...base, edge: { validate: { ok: true, at: iso(NOW) }, future: 1 } });
		expect(parsed.edge?.validate?.ok).toBe(true);
		expect(edgeStatusSchema.safeParse({ certificates: [{ host: 'a', notAfter: iso(NOW) }] }).success).toBe(true);
	});

	test('findings are worst first, with the soonest certificate', () => {
		const findings = edgeFindings(
			{
				validate: { ok: true, at: iso(NOW), version: 7 },
				reload: { ok: false, at: iso(NOW), error: 'dial unix /run/caddy/admin.sock: connect: permission denied\nmore' },
				caddyGroups: { ok: null, at: iso(NOW), detail: 'no /proc' },
				certificates: [
					{ host: 'late.test', notAfter: iso(NOW + 80 * DAY) },
					{ host: 'soon.test', notAfter: iso(NOW + 10 * DAY), issuer: 'R11' },
				],
				certificateFetch: { ok: false, at: iso(NOW), error: 'certificates/activation -> 503' },
			},
			NOW,
		);
		expect(findings.map((finding) => `${finding.key}:${finding.tone}`)).toEqual([
			'reload:fail',
			'certificate:warn',
			'fetch:warn',
			'groups:unknown',
			'validate:ok',
		]);
		expect(findings[0]!.detail).toContain('permission denied');
		expect(findings[0]!.detail).not.toContain('more');
		expect(findings[1]!.label).toBe('cert 10 d');
		expect(findings[1]!.detail).toContain('soon.test');
		expect(findings[1]!.detail).toContain('R11');
	});

	test('an expired or nearly expired certificate fails; nothing is reported for no report', () => {
		expect(edgeFindings({ certificates: [{ host: 'x', notAfter: iso(NOW - DAY) }] }, NOW)[0]).toMatchObject({ tone: 'fail', label: 'cert expired' });
		expect(edgeFindings({ certificates: [{ host: 'x', notAfter: iso(NOW + 2 * DAY) }] }, NOW)[0]!.tone).toBe('fail');
		expect(edgeFindings(null, NOW)).toEqual([]);
		expect(edgeFindings({ caddyGroups: { ok: false, at: iso(NOW) } }, NOW)[0]).toMatchObject({ key: 'groups', tone: 'fail' });
	});
});

describe('fleet doctor summary (D440)', () => {
	const check = (area: FleetDoctorCheck['area'], status: FleetDoctorCheck['status'], id: string = area): FleetDoctorCheck => ({
		area,
		id,
		title: id,
		status,
		evidence: [],
		fix: null,
		href: '/x',
		subject: null,
	});

	test('fails first, area order within a status; ok only without a failure', () => {
		const hrefs = { nodes: '/nodes', ha: '/ha', drain: '/d', updates: '/u', edge: '/e', certificates: '/c', backups: '/b', disk: '/k', mesh: '/m' };
		const report = summarizeFleetDoctor(
			[check('mesh', 'pass'), check('edge', 'warn'), check('backups', 'fail'), check('nodes', 'fail'), check('nodes', 'pass', 'n2')],
			hrefs,
			iso(NOW),
		);
		expect(report.ok).toBe(false);
		expect(report.counts).toEqual({ pass: 2, warn: 1, fail: 2 });
		expect(report.checks.map((entry) => `${entry.area}:${entry.status}`)).toEqual(['nodes:fail', 'backups:fail', 'edge:warn', 'nodes:pass', 'mesh:pass']);
		expect(report.areas.map((area) => `${area.area}:${area.status}`)).toEqual(['nodes:fail', 'edge:warn', 'backups:fail', 'mesh:pass']);
		expect(report.areas[0]!.href).toBe('/nodes');
		expect(summarizeFleetDoctor([check('edge', 'warn')], hrefs, iso(NOW)).ok).toBe(true);
	});
});

describe('HA role tokens (D444)', () => {
	test('tokens sort, and diff reports only nodes whose roles differ', () => {
		const tokens = haRoleTokens({
			control: 'standby',
			databasePrimaries: [{ id: 'd2', name: 'orders' }],
			databaseReplicas: [{ id: 'd1', name: 'auth', status: 'streaming' }],
		});
		expect(tokens).toEqual(['control:standby', 'db-primary:orders', 'db-replica:auth']);
		expect(diffHaRoles({ a: ['control:primary'], b: ['control:standby'] }, { a: ['control:standby'], b: ['control:standby'], c: [] })).toEqual([
			{ nodeId: 'a', before: ['control:primary'], after: ['control:standby'] },
		]);
	});
});
