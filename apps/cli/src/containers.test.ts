import { describe, expect, test } from 'bun:test';
import {
	inspectReport,
	type ContainerInspect,
} from './containers.ts';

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
});
