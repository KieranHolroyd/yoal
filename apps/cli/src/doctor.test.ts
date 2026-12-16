import { describe, expect, test } from 'bun:test';
import { ApiClient } from './api.ts';
import { formatFleetDoctor, type FleetDoctorReportView } from './ha-checks.ts';

/** `yoal doctor` (D440): the fleet doctor, with the HA doctor as the fallback for older control planes. */

const report: FleetDoctorReportView = {
	ok: false,
	counts: { pass: 1, warn: 1, fail: 1 },
	areas: [
		{ area: 'nodes', label: 'Nodes and heartbeats', status: 'pass', counts: { pass: 1, warn: 0, fail: 0 }, href: '/nodes' },
		{ area: 'edge', label: 'Edge (Caddy)', status: 'fail', counts: { pass: 0, warn: 0, fail: 1 }, href: '/nodes' },
		{ area: 'mesh', label: 'Overlay mesh', status: 'warn', counts: { pass: 0, warn: 1, fail: 0 }, href: '/nodes/vpn' },
	],
	checks: [
		{
			area: 'edge',
			id: 'edge.groups',
			title: 'edge-1: Caddy lacks group',
			status: 'fail',
			evidence: ['The running Caddy is not in the agent group.'],
			fix: { kind: 'command', value: 'sudo systemctl restart caddy' },
			href: '/nodes',
			subject: { kind: 'node', id: 'n1', name: 'edge-1' },
		},
		{
			area: 'mesh',
			id: 'mesh.relayed',
			title: 'a ↔ b is relayed through a hub',
			status: 'warn',
			evidence: ['No handshake within 120 s'],
			fix: { kind: 'manual', value: 'Allow UDP 51820' },
			href: '/nodes/vpn',
			subject: null,
		},
		{ area: 'nodes', id: 'nodes', title: 'edge-1 is healthy', status: 'pass', evidence: ['online'], fix: null, href: '/nodes', subject: null },
	],
	generatedAt: '2026-12-15T10:00:00.000Z',
};

describe('formatFleetDoctor', () => {
	test('areas first, then problems with fix and the full page link, then passes', () => {
		const text = formatFleetDoctor(report, { origin: 'https://control.example.com/' });
		const lines = text.split('\n');
		expect(lines[0]).toBe('Doctor: needs attention (1 ok, 1 warn, 1 fail)');
		expect(lines[2]).toContain('Edge (Caddy)');
		expect(lines[2]).toContain('FAIL');
		expect(text).toContain('fix (command): sudo systemctl restart caddy');
		expect(text).toContain('page: https://control.example.com/nodes');
		expect(text).toContain('page: https://control.example.com/nodes/vpn');
		expect(lines.at(-1)).toBe('ok    nodes         edge-1 is healthy');
	});
});

describe('ApiClient.getFleetDoctor', () => {
	async function serve(handler: (request: Request) => Response, run: (client: ApiClient) => Promise<void>): Promise<void> {
		const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handler });
		try {
			await run(new ApiClient({ baseUrl: `http://127.0.0.1:${server.port}`, token: 'sk_test' }));
		} finally {
			server.stop(true);
		}
	}

	test('reads /api/v1/doctor', async () => {
		const paths: string[] = [];
		await serve(
			(request) => {
				paths.push(new URL(request.url).pathname);
				return Response.json(report);
			},
			async (client) => {
				const result = await client.getFleetDoctor();
				expect(result?.report.ok).toBe(false);
			},
		);
		expect(paths).toEqual(['/api/v1/doctor']);
	});

	test('returns null from a control plane without it, so the command falls back', async () => {
		await serve(
			() => Response.json({ error: { code: 'not_found', message: 'Not found' } }, { status: 404 }),
			async (client) => {
				expect(await client.getFleetDoctor()).toBeNull();
			},
		);
	});
});
