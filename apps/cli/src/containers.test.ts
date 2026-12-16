import { describe, expect, test } from 'bun:test';
import {
	ContainerConsoleClient,
	inspectReport,
	type ContainerInspect,
} from './containers.ts';
import type { ApiClient } from './api.ts';

describe('download', () => {
	const clientWith = (headers: Record<string, string>) =>
		({
			raw: async () => new Response('bytes', { headers }),
		}) as unknown as ApiClient;

	test('size is null when the response has no Content-Length', async () => {
		const result = await new ContainerConsoleClient(clientWith({}), 'proj').download('/data/db');
		expect(result.size).toBeNull();
		await result.body.cancel();
	});

	test('size is the Content-Length when the node sent one', async () => {
		const result = await new ContainerConsoleClient(clientWith({ 'content-length': '5' }), 'proj').download('/data/db');
		expect(result.size).toBe(5);
		await result.body.cancel();
	});
});

describe('output', () => {
	test('inspectReport keeps env values out and lists processes', () => {
		const container = {
			id: 'wld_x',
			name: 'yoal-workload-wld_x',
			exists: true,
			state: { status: 'running', running: true, paused: false, restarting: false, oomKilled: false, exitCode: 0, error: null, startedAt: '2026-11-07T10:00:00Z', finishedAt: null, health: null },
			unit: { activeState: 'active', subState: 'running', restarts: 1 },
			image: { name: 'ghcr.io/acme/api:1', id: 'abc', digest: 'sha256:0123456789abcdef0123' },
			config: { entrypoint: ['node'], command: ['server.js'], workingDir: '/app', user: '1000', hostname: null, envNames: ['DATABASE_URL'], labels: {} },
			security: { readOnlyRootfs: true, capAdd: [], capDrop: ['ALL'], noNewPrivileges: true },
			network: { ports: [{ container: '3000/tcp', host: '127.0.0.1:41000' }], networks: [] },
			mounts: [{ destination: '/data', type: 'bind', readOnly: false, browsable: true, note: null }],
			stats: null,
			processes: [{ pid: 1, ppid: 0, uid: 1000, state: 'S', rssBytes: 4096, cpuMicros: 2_000_000, startedAt: null, command: 'node server.js' }],
		} satisfies ContainerInspect;
		const report = inspectReport(container, { replica: null, nodeId: 'n', nodeName: 'edge', desiredId: 'wld_x' }).join('\n');
		expect(report).toContain('yoal-workload-wld_x  running');
		expect(report).toContain('Command     node server.js');
		expect(report).toContain('DATABASE_URL');
		expect(report).toContain('node server.js');
		expect(report).toContain('3000/tcp → 127.0.0.1:41000');
	});

	test('inspectReport rounds CPU time before splitting minutes and seconds', () => {
		const container = {
			id: 'wld_x',
			name: 'yoal-workload-wld_x',
			exists: true,
			state: { status: 'running', running: true, paused: false, restarting: false, oomKilled: false, exitCode: 0, error: null, startedAt: null, finishedAt: null, health: null },
			unit: { activeState: 'active', subState: 'running', restarts: 0 },
			image: { name: null, id: null, digest: null },
			config: { entrypoint: [], command: [], workingDir: null, user: null, hostname: null, envNames: [], labels: {} },
			security: { readOnlyRootfs: false, capAdd: [], capDrop: [], noNewPrivileges: false },
			network: { ports: [], networks: [] },
			mounts: [],
			stats: null,
			processes: [{ pid: 1, ppid: 0, uid: 0, state: 'S', rssBytes: 0, cpuMicros: 119_600_000, startedAt: null, command: 'worker' }],
		} satisfies ContainerInspect;
		const report = inspectReport(container, undefined).join('\n');
		expect(report).toContain('2m0s');
		expect(report).not.toContain('1m60s');
	});
});
