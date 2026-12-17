import { describe, expect, test, afterEach } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHelperConfig } from './config.ts';
import { createHandler, startHelperServer, type HelperRuntime } from './server.ts';
import type { HelperWorkloadStatus } from './systemd.ts';
import type { HelperPitrStatus } from './pitr.ts';
import type { WorkloadActivation, WorkloadDesired } from './validate.ts';

const SHA = 'a'.repeat(64);
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function workloadInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 'wld_abc123',
		projectId: 'prj_abc123',
		projectSlug: 'my-app',
		deploymentId: 'dep_abc123',
		runtime: 'process',
		status: 'running',
		release: SHA,
		upstream: 'unix//run/yoal-workloads/prj_abc123.sock',
		memoryMb: 256,
		cpus: 1,
		port: 3000,
		healthPath: '/health',
		socketActivation: true,
		activationVersion: 'b'.repeat(64),
		env: {},
		secrets: [],
		dataSizeMb: null,
		...overrides,
	};
}

function activationInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		workloadId: 'wld_abc123',
		activationVersion: 'b'.repeat(64),
		env: {},
		files: {},
		...overrides,
	};
}

class FakeRuntime implements HelperRuntime {
	calls: string[] = [];
	failApply = false;
	applyInput: { workload: WorkloadDesired; activation: WorkloadActivation } | null = null;

	async ensureSlice(options: { memoryMb: number; cpuWeight?: number }): Promise<void> {
		this.calls.push(`slice:${options.memoryMb}:${options.cpuWeight}`);
	}

	async apply(workload: WorkloadDesired, activation: WorkloadActivation): Promise<HelperWorkloadStatus> {
		if (this.failApply) throw new Error('systemctl restart failed (1): unit not found');
		this.applyInput = { workload, activation };
		this.calls.push(`apply:${workload.id}`);
		return { id: workload.id, status: 'running', restarts: 0 };
	}

	async remove(id: string): Promise<void> {
		this.calls.push(`remove:${id}`);
	}

	async stop(id: string): Promise<void> {
		this.calls.push(`stop:${id}`);
	}

	async restart(id: string): Promise<void> {
		this.calls.push(`restart:${id}`);
	}

	async purge(id: string): Promise<void> {
		this.calls.push(`purge:${id}`);
	}

	async dumpDatabase(id: string): Promise<{ path: string; sizeBytes: number; filename: string }> {
		this.calls.push(`dump:${id}`);
		return { path: '/tmp/unused.dump', sizeBytes: 0, filename: `${id}.dump` };
	}

	async restoreDatabase(id: string): Promise<void> {
		this.calls.push(`restore:${id}`);
	}

	async rotateDatabaseRole(id: string, role: string): Promise<void> {
		this.calls.push(`rotate:${id}:${role}`);
	}

	async applyDatabaseCredential(
		id: string,
		action: string,
		role: string,
		username: string,
		password?: string,
	): Promise<void> {
		this.calls.push(`credential:${id}:${action}:${role}:${username}:${password ?? ''}`);
	}

	async ensureStudioPrincipal(id: string, password: string): Promise<void> {
		this.calls.push(`studio-principal:${id}:${password.length}`);
	}

	async restartPooler(id: string): Promise<void> {
		this.calls.push(`restart-pooler:${id}`);
	}

	failStudio = false;

	async startStudio(): Promise<void> {
		if (this.failStudio)
			throw new Error('systemctl start failed (5): Failed to start yoal-studio.service: Unit yoal-studio.service not found.');
		this.calls.push('studio-start');
	}

	async stopStudio(): Promise<void> {
		this.calls.push('studio-stop');
	}

	async pitrConfigure(id: string, repo: unknown, stanza: unknown): Promise<{ stanza: string; configPath: string }> {
		this.calls.push(`pitr-configure:${id}:${String(stanza)}`);
		return { stanza: String(stanza), configPath: `/run/yoal-workloads/${id}/pgbackrest.conf` };
	}

	async pitrBaseBackup(
		id: string,
		type: unknown,
		stanza: unknown,
	): Promise<{ stanza: string; type: 'full' | 'diff' | 'incr' }> {
		this.calls.push(`pitr-basebackup:${id}:${String(type)}:${String(stanza)}`);
		return { stanza: String(stanza), type: type === 'diff' || type === 'incr' ? type : 'full' };
	}

	async pitrRestore(
		id: string,
		input: { targetDatabaseId: unknown; targetTime: unknown },
	): Promise<{ targetDatabaseId: string; targetTime: number; verified: true }> {
		this.calls.push(`pitr-restore:${id}:${String(input.targetDatabaseId)}`);
		return { targetDatabaseId: String(input.targetDatabaseId), targetTime: Number(input.targetTime), verified: true };
	}

	async pitrStatus(id: string): Promise<HelperPitrStatus> {
		this.calls.push(`pitr-status:${id}`);
		return {
			configured: false,
			stanza: id,
			repo: { bucket: null, region: null, endpoint: null, path: null },
			archiveStatus: 'unknown',
			recoverableFrom: null,
			recoverableTo: null,
			backupCount: 0,
			newestBackupAt: null,
			newestBackupType: null,
			lastArchivedAt: null,
			lastFailedAt: null,
			repoMessage: null,
		};
	}

	async status(id: string): Promise<HelperWorkloadStatus> {
		return { id, status: 'running', restarts: 2 };
	}

	async volumesInventory() {
		this.calls.push('volumes:inventory');
		return { generatedAt: '2026-11-05T00:00:00.000Z', mounts: [], devices: [] };
	}

	async syncVolumes(volumes: unknown) {
		this.calls.push(`volumes:sync:${Array.isArray(volumes) ? volumes.length : 'invalid'}`);
		return Array.isArray(volumes) ? volumes.length : 0;
	}

	async verifyVolume(input: { mountPath: string; sourceKey: string }) {
		this.calls.push(`volumes:verify:${input.mountPath}:${input.sourceKey}`);
		return { ok: true, mountPath: input.mountPath, sourceKey: input.sourceKey, message: null };
	}

	logReads: Array<{ id: string; cursor?: string; lines?: number }> = [];

	async logs(id: string, options: { cursor?: string; lines?: number } = {}) {
		this.logReads.push({ id, ...options });
		return {
			entries: [
				{ cursor: 's=1', ts: 1_700_000_000_000, priority: 6, message: 'listening on :3000' },
			],
			nextCursor: 's=1',
		};
	}
}

function handler(runtime: HelperRuntime = new FakeRuntime()): (request: Request) => Promise<Response> {
	return createHandler(runtime, { version: '0.1.0' });
}

function post(path: string, body: unknown): Request {
	return new Request(`http://localhost${path}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});
}

describe('helper HTTP surface', () => {
	test('applies a validated workload and activation', async () => {
		const runtime = new FakeRuntime();
		const response = await handler(runtime)(
			post('/v1/workloads', { workload: workloadInput(), activation: activationInput() }),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as { ok: boolean; workload: HelperWorkloadStatus };
		expect(body.workload.status).toBe('running');
		expect(runtime.calls).toEqual(['apply:wld_abc123']);
		expect(runtime.applyInput?.workload.id).toBe('wld_abc123');
	});

	test('rejects a workload whose activation belongs to another version', async () => {
		const response = await handler()(
			post('/v1/workloads', {
				workload: workloadInput(),
				activation: activationInput({ activationVersion: SHA }),
			}),
		);
		expect(response.status).toBe(400);
	});

	test('reads platform unit logs by allow-list key only', async () => {
		const runtime = new FakeRuntime();
		const reads: Array<{ unit: string; cursor?: string; lines?: number }> = [];
		Object.assign(runtime, {
			platformLogs: async (unit: string, options: { cursor?: string; lines?: number } = {}) => {
				reads.push({ unit, ...options });
				return { entries: [{ cursor: 's=2', ts: 1_700_000_000_000, priority: 6, message: 'agent up' }], nextCursor: 's=2' };
			},
		});
		const ok = await handler(runtime)(new Request('http://localhost/v1/platform-logs/yoal-agent?cursor=s%3D1&lines=20'));
		expect(ok.status).toBe(200);
		expect(((await ok.json()) as { nextCursor: string }).nextCursor).toBe('s=2');
		expect(reads).toEqual([{ unit: 'yoal-agent', cursor: 's=1', lines: 20 }]);

		for (const path of ['/v1/platform-logs/sshd', '/v1/platform-logs/yoal-agent?lines=5000'])
			expect((await handler(runtime)(new Request(`http://localhost${path}`))).status).toBe(400);
		expect((await handler(runtime)(new Request('http://localhost/v1/platform-logs/yoal-agent.service'))).status).toBe(404);
		expect((await handler(runtime)(new Request('http://localhost/v1/platform-logs/yoal-agent', { method: 'POST' }))).status).toBe(405);
		expect(reads).toHaveLength(1);
		// An older runtime without the verb answers 404.
		expect((await handler()(new Request('http://localhost/v1/platform-logs/yoal-agent'))).status).toBe(404);
	});

	test('refuses to purge anything but a db_ or st_ id', async () => {
		const runtime = new FakeRuntime();
		for (const raw of ['wld_abc123', '..%2Fstate', 'db_', 'db_a%2Fb', 'st_', 'st_a%2Fb', '%E0%A4%A']) {
			const response = await handler(runtime)(
				new Request(`http://localhost/v1/workloads/${raw}/purge`, { method: 'POST' }),
			);
			expect(response.status).toBe(400);
		}
		expect(runtime.calls).toEqual([]);
	});

	test('rejects unsafe ids in the path', async () => {
		const response = await handler()(new Request('http://localhost/v1/workloads/..%2Fetc'));
		expect(response.status).toBe(400);
	});

	test('maps malformed bodies, wrong methods and unknown paths', async () => {
		const runtime = new FakeRuntime();
		const malformed = await handler(runtime)(
			new Request('http://localhost/v1/slice', { method: 'POST', body: 'not json' }),
		);
		expect(malformed.status).toBe(400);

		const wrongMethod = await handler(runtime)(new Request('http://localhost/v1/slice'));
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get('allow')).toBe('POST');

		const unknown = await handler(runtime)(new Request('http://localhost/v1/nope'));
		expect(unknown.status).toBe(404);
	});

	test('surfaces runtime failures as 500 without a request echo', async () => {
		const runtime = new FakeRuntime();
		runtime.failApply = true;
		const response = await handler(runtime)(
			post('/v1/workloads', { workload: workloadInput(), activation: activationInput() }),
		);
		expect(response.status).toBe(500);
		const body = (await response.json()) as { error: string };
		expect(body.error).toContain('systemctl');
		expect(body.error).not.toContain('activation');
	});

	test('applies a named database credential without exposing it in the response', async () => {
		const runtime = new FakeRuntime();
		const response = await handler(runtime)(
			post('/v1/workloads/db_abc123/credential', {
				action: 'grant',
				role: 'readonly',
				username: 'yoal_readonly_deadbeef',
				password: 'abcdefghijklmnop',
			}),
		);
		expect(response.status).toBe(200);
		const body = await response.json();
		expect(body).toEqual({ ok: true, credential: { action: 'grant', role: 'readonly' } });
		expect(runtime.calls).toEqual([
			'credential:db_abc123:grant:readonly:yoal_readonly_deadbeef:abcdefghijklmnop',
		]);
		expect(JSON.stringify(body)).not.toContain('abcdefghijklmnop');
	});

	test('rejects oversized bodies', async () => {
		const small = createHandler(new FakeRuntime(), { version: '0.1.0', maxBodyBytes: 16 });
		const response = await small(post('/v1/slice', { memoryMb: 1024 }));
		expect(response.status).toBe(413);
	});

	test('binds a group-restricted unix socket and removes it on stop', async () => {
		const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-helper-server-'));
		directories.push(dir);
		const config = loadHelperConfig({ YOAL_HELPER_SOCKET: join(dir, 'helper.sock') });
		const helper = await startHelperServer(config, new FakeRuntime());
		try {
			expect((await fs.stat(config.socketPath)).mode & 0o777).toBe(0o660);
			const response = await fetch('http://localhost/healthz', { unix: config.socketPath });
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ ok: true, version: config.version });
		} finally {
			await helper.stop();
		}
		await expect(fs.stat(config.socketPath)).rejects.toThrow();
	});

	test('serves batched workload status and batched log reads (H4, H6)', async () => {
		const runtime = new FakeRuntime();
		const platformReads: string[] = [];
		Object.assign(runtime, {
			platformLogs: async (unit: string, options: { cursor?: string; lines?: number } = {}) => {
				platformReads.push(unit);
				if (unit === 'caddy') {
					return {
						entries: [{ cursor: 'c=1', ts: 1_700_000_000_000, priority: 6, message: 'ready' }],
						nextCursor: 'c=1',
					};
				}
				return { entries: [], nextCursor: options.cursor ?? null };
			},
		});
		const handle = handler(runtime);

		const statusRes = await handle(post('/v1/workloads/status', { ids: ['wld_one', 'wld_two'] }));
		expect(statusRes.status).toBe(200);
		expect(await statusRes.json()).toEqual({
			ok: true,
			workloads: [
				{ id: 'wld_one', status: 'running', restarts: 2 },
				{ id: 'wld_two', status: 'running', restarts: 2 },
			],
		});

		const logRes = await handle(post('/v1/workloads/logs/batch', { cursors: { wld_one: null, wld_two: 's=0' }, lines: 50 }));
		expect(logRes.status).toBe(200);
		const logBody = (await logRes.json()) as { ok: boolean; results: Record<string, unknown>; errors: Record<string, string> };
		expect(logBody.ok).toBe(true);
		expect(Object.keys(logBody.results).sort()).toEqual(['wld_one', 'wld_two']);
		expect(logBody.errors).toEqual({});

		const platRes = await handle(post('/v1/platform-logs/batch', { cursors: { caddy: null, 'yoal-agent': 'a=0' }, lines: 50 }));
		expect(platRes.status).toBe(200);
		const platBody = (await platRes.json()) as { ok: boolean; results: Record<string, unknown> };
		expect(platBody.ok).toBe(true);
		// Unchanged empty units are omitted from the batch response.
		expect(Object.keys(platBody.results)).toEqual(['caddy']);
		expect(platformReads).toEqual(['caddy', 'yoal-agent']);

		// Rejects non-allowlisted platform units.
		const badPlat = await handle(post('/v1/platform-logs/batch', { cursors: { sshd: null } }));
		expect(badPlat.status).toBe(400);
	});
});
