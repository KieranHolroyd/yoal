import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import {
	cloudShellIdPattern,
	cloudShellLimits,
	containerConsoleActivationSchema,
	containerConsoleHost,
	DEFAULT_FEATURES,
	desiredStateSchema,
} from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-cloud-shell-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-11-22T10:00:00Z');
const features = { ...DEFAULT_FEATURES, CLOUD_SHELL: true, CONTAINER_CONSOLE: false };
const GIB = 1024 ** 3;

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		features,
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const deployer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'deployer' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_3', orgId: 'org_1', role: 'viewer' });
const apiKey = buildPrincipal({ kind: 'apiKey', userId: 'user_1', orgId: 'org_1', role: 'owner', granted: ['cloudShell:use'] });

let edgeToken = '';
let edgeId = '';

function heartbeat(capabilities: string[], extra: Record<string, unknown> = {}) {
	core.nodes.heartbeat(edgeToken, {
		nodeId: edgeId,
		agentVersion: '0.1.0',
		actualStateVersion: 1,
		status: 'online',
		caddyOk: true,
		capabilities,
		stats: {
			cpuPercent: 5,
			memoryBytes: GIB,
			memoryTotalBytes: 8 * GIB,
			diskUsedBytes: 10 * GIB,
			diskTotalBytes: 100 * GIB,
			diskFreeBytes: 90 * GIB,
		},
		releases: [],
		...extra,
	} as never);
}

function failure(fn: () => unknown): { status: number; message: string } {
	try {
		fn();
	} catch (error) {
		return error as { status: number; message: string };
	}
	throw new Error('expected the call to throw');
}

async function desired() {
	return desiredStateSchema.parse(await core.nodes.desiredState(edgeToken));
}

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'edge').token, name: 'edge' });
	edgeToken = joined.token;
	edgeId = joined.nodeId;
	heartbeat(['node-tasks']);
});

describe('cloud shell', () => {
	test('needs cloudShell:use and a signed-in person', () => {
		expect(core.cloudShells.state(owner)).toMatchObject({ enabled: true, shell: null, limits: { diskMb: 1024 } });
		expect(failure(() => core.cloudShells.state(viewer)).message).toMatch(/cloudShell:use/);
		expect(failure(() => core.cloudShells.start(apiKey)).status).toBe(403);
	});

	test('refuses to start before a node can run one', () => {
		expect(failure(() => core.cloudShells.start(owner)).message).toMatch(/advertises "cloud-shell"/);
	});

	test('starts on a capable node with the CLI signed in, and the node gets the workload', async () => {
		heartbeat(['node-tasks', 'container-console', 'cloud-shell']);
		const shell = core.cloudShells.start(owner);
		expect(shell).toMatchObject({ status: 'starting', node: { id: edgeId, name: 'edge' }, diskMb: 1024, home: '/home/yoal', cliSignedIn: true });
		expect(shell.id).toMatch(cloudShellIdPattern);
		expect(shell.image).toBe('ghcr.io/kieranholroyd/yoal-cloud-shell:0.1.0');

		const state = await desired();
		const workload = state.workloads.find((item) => item.id === shell.id)!;
		expect(workload).toMatchObject({
			runtime: 'container',
			image: 'ghcr.io/kieranholroyd/yoal-cloud-shell:0.1.0',
			ingress: 'none',
			memoryMb: cloudShellLimits.memoryMb,
			cloudShell: { diskMb: 1024 },
			secrets: [],
			env: {},
		});
		// The key travels only in the activation, never in desired state.
		expect(JSON.stringify(state)).not.toContain('yoal_');
		// The console front opens for the shell even with the container console switched off.
		expect(state.containerConsole).toEqual({ port: 8084 });
		expect(state.databaseGateway.routes).toContainEqual({ host: containerConsoleHost(edgeId), upstream: '127.0.0.1:8084' });

		const activation = await core.workloads.activationFor(edgeId, shell.id);
		expect(activation.activationVersion).toBe(workload.activationVersion);
		expect(activation.env).toMatchObject({ YOAL_URL: 'https://control.test', YOAL_CONTENT_DOMAIN: 'sites.test', YOAL_CLOUD_SHELL: '1' });
		const verified = core.ctx.accessKeys.verify(activation.env.YOAL_TOKEN!);
		expect(verified).toMatchObject({ orgId: 'org_1', principalType: 'user', principalId: 'user_1' });
		expect(failure(() => core.cloudShells.activation('node_other', shell.id)).status).toBe(403);
	});

	test('a running report from a node that converged moves it to running; starting again is a no-op', () => {
		const id = core.cloudShells.state(owner).shell!.id;
		// The node fetched the activation (the test above) and is preparing the shell.
		expect(core.cloudShells.state(owner).shell!.progress).toMatchObject({ stage: 'preparing', restarts: 0 });
		heartbeat(['node-tasks', 'container-console', 'cloud-shell'], {
			workloads: [{ id, status: 'running', restarts: 0 }],
			actualStateVersion: core.nodes.stateVersion(),
		});
		const shell = core.cloudShells.state(owner).shell!;
		expect(shell).toMatchObject({ status: 'running', progress: null });
		expect(core.cloudShells.start(owner)).toMatchObject({ id, status: 'running' });
	});

	test('console tokens name the person’s own shell and nobody else’s', () => {
		const endpoint = core.containerConsole.cloudShellEndpoint(owner);
		expect(endpoint.host).toBe(containerConsoleHost(edgeId));
		const activation = containerConsoleActivationSchema.parse(core.containerConsole.activation(edgeId, endpoint.token));
		expect(activation).toMatchObject({ workloadId: endpoint.desiredId, userId: 'user_1', scopes: ['inspect', 'files', 'exec'] });
		expect(endpoint.desiredId).toMatch(cloudShellIdPattern);
		// Someone else has no running shell to reach; a key never reaches one.
		expect(failure(() => core.containerConsole.cloudShellEndpoint(deployer)).message).toMatch(/not running/);
		expect(failure(() => core.containerConsole.cloudShellEndpoint(apiKey)).status).toBe(403);
	});

	test('a role that cannot create access keys gets a shell without a signed-in CLI', async () => {
		const shell = core.cloudShells.start(deployer);
		expect(shell.cliSignedIn).toBe(false);
		const activation = await core.workloads.activationFor(edgeId, shell.id);
		expect(activation.env.YOAL_TOKEN).toBeUndefined();
		core.cloudShells.stop(deployer);
	});

	test('the sweep stops an idle shell and revokes its key; the disk stays for the next start', async () => {
		const before = core.cloudShells.state(owner).shell!;
		const first = await core.workloads.activationFor(edgeId, before.id);
		const key = first.env.YOAL_TOKEN!;
		clock += cloudShellLimits.idleMs - 60_000;
		expect(core.cloudShells.sweep()).toEqual({ stopped: 0 });
		// Typing in the console counts as activity.
		core.containerConsole.cloudShellEndpoint(owner);
		clock += cloudShellLimits.idleMs - 60_000;
		expect(core.cloudShells.sweep()).toEqual({ stopped: 0 });
		clock += 2 * 60_000;
		expect(core.cloudShells.sweep()).toEqual({ stopped: 1 });

		expect(core.cloudShells.state(owner).shell).toMatchObject({ id: before.id, status: 'stopped', cliSignedIn: false });
		expect(core.ctx.accessKeys.verify(key)).toBeUndefined();
		const state = await desired();
		expect(state.workloads.some((item) => item.id === before.id)).toBe(false);
		expect(state.cloudShellPurges).toBeUndefined();
		expect(failure(() => core.containerConsole.cloudShellEndpoint(owner)).message).toMatch(/not running/);

		const again = core.cloudShells.start(owner);
		expect(again.id).toBe(before.id);
		// A new generation and key: the node re-applies the unit, so the container starts fresh.
		const workload = (await desired()).workloads.find((item) => item.id === before.id)!;
		expect(workload.activationVersion).not.toBe(first.activationVersion);
		expect((await core.workloads.activationFor(edgeId, before.id)).env.YOAL_TOKEN).not.toBe(key);
	});

	test('a shell is stopped after the session limit even while in use', () => {
		const started = clock;
		while (clock - started < cloudShellLimits.maxSessionMs) {
			clock += 10 * 60_000;
			core.cloudShells.touch(owner);
			core.cloudShells.sweep();
		}
		expect(core.cloudShells.state(owner).shell!.status).toBe('stopped');
	});

	test('reset hands the disk to the node and forgets the shell once it is gone', async () => {
		const id = core.cloudShells.start(owner).id;
		expect(core.cloudShells.reset(owner)).toEqual({ reset: true });
		expect(core.cloudShells.state(owner).shell).toBeNull();
		const state = await desired();
		expect(state.workloads.some((item) => item.id === id)).toBe(false);
		expect(state.cloudShellPurges).toEqual([id]);

		heartbeat(['node-tasks', 'container-console', 'cloud-shell'], { purgedCloudShells: [id] });
		expect((await desired()).cloudShellPurges).toBeUndefined();
		// The next start is a new shell with an empty disk.
		const fresh = core.cloudShells.start(owner);
		expect(fresh.id).not.toBe(id);
		core.cloudShells.stop(owner);
	});

	test('switching the feature off stops every shell', async () => {
		const id = core.cloudShells.start(owner).id;
		features.CLOUD_SHELL = false;
		try {
			expect(core.cloudShells.sweep()).toEqual({ stopped: 1 });
			expect((await desired()).workloads.some((item) => item.id === id)).toBe(false);
			expect(failure(() => core.cloudShells.start(owner)).status).toBe(409);
		} finally {
			features.CLOUD_SHELL = true;
		}
	});

	test('progress follows the node: queued, preparing once it fetches the start, booting while it restarts', async () => {
		const caps = ['node-tasks', 'container-console', 'cloud-shell'];
		const started = core.cloudShells.start(owner);
		expect(started.progress).toMatchObject({ stage: 'queued', pickedUpAt: null, restarts: 0, restartLimit: cloudShellLimits.startRestartLimit });
		expect(started.progress!.nodeSeenAt).not.toBeNull();
		// The last run's container still reports: neither its `running` nor its `failed` counts.
		heartbeat(caps, { workloads: [{ id: started.id, status: 'running', restarts: 0 }] });
		heartbeat(caps, { workloads: [{ id: started.id, status: 'failed', restarts: 0 }] });
		expect(core.cloudShells.state(owner).shell).toMatchObject({ status: 'starting', message: null, progress: { stage: 'queued' } });

		await core.workloads.activationFor(edgeId, started.id);
		expect(core.cloudShells.state(owner).shell!.progress).toMatchObject({ stage: 'preparing', pickedUpAt: new Date(clock).toISOString() });
		// Still the old container until the node converges (or has had the start for a while).
		heartbeat(caps, { workloads: [{ id: started.id, status: 'running', restarts: 0 }] });
		expect(core.cloudShells.state(owner).shell!.status).toBe('starting');
		clock += 2 * 60_000;
		heartbeat(caps, { workloads: [{ id: started.id, status: 'running', restarts: 0 }] });
		expect(core.cloudShells.state(owner).shell!.status).toBe('running');
		core.cloudShells.stop(owner);
	});

	test('a container that keeps exiting stops the start with the reason, until the next start', async () => {
		const caps = ['node-tasks', 'container-console', 'cloud-shell'];
		const id = core.cloudShells.start(owner).id;
		await core.workloads.activationFor(edgeId, id);
		heartbeat(caps, { workloads: [{ id, status: 'starting', restarts: 2 }] });
		expect(core.cloudShells.state(owner).shell).toMatchObject({
			status: 'starting',
			message: null,
			progress: { stage: 'booting', restarts: 2 },
		});
		heartbeat(caps, { workloads: [{ id, status: 'starting', restarts: cloudShellLimits.startRestartLimit }] });
		const failed = core.cloudShells.state(owner).shell!;
		expect(failed).toMatchObject({ status: 'stopped', cliSignedIn: false });
		expect(failed.message).toContain(`exited ${cloudShellLimits.startRestartLimit} times`);
		expect(failed.message).toContain('yoal-cloud-shell');
		expect((await desired()).workloads.some((item) => item.id === id)).toBe(false);

		expect(core.cloudShells.start(owner)).toMatchObject({ id, status: 'starting', message: null });
	});

	test('a shell that never starts is stopped after the start timeout', () => {
		expect(core.cloudShells.state(owner).shell!.status).toBe('starting');
		clock += cloudShellLimits.startTimeoutMs - 60_000;
		expect(core.cloudShells.sweep()).toEqual({ stopped: 0 });
		clock += 2 * 60_000;
		expect(core.cloudShells.sweep()).toEqual({ stopped: 1 });
		expect(core.cloudShells.state(owner).shell!.message).toMatch(/did not start your cloud shell within 10 minutes/);
	});
});

describe('cloud shell settings', () => {
	const person = buildPrincipal({ kind: 'user', userId: 'user_5', orgId: 'org_1', role: 'owner' });
	const caps = ['node-tasks', 'container-console', 'cloud-shell'];

	test('defaults, validation and the node picker', () => {
		heartbeat(caps);
		const state = core.cloudShells.state(person);
		expect(state.settings).toEqual({ nodeId: null, diskMb: 1024, memoryMb: 512, cpus: 1, idleMinutes: 20 });
		expect(state.nodes).toEqual([
			expect.objectContaining({ id: edgeId, name: 'edge', online: true, unavailable: null, canGrowDisk: false }),
		]);
		expect(failure(() => core.cloudShells.updateSettings(person, { diskMb: 1000 })).message).toMatch(/multiples of 256/);
		expect(failure(() => core.cloudShells.updateSettings(person, { memoryMb: 65_536 })).status).toBe(422);
		expect(failure(() => core.cloudShells.updateSettings(person, { nodeId: 'nod_missing' })).message).toMatch(/does not exist/);
		expect(failure(() => core.cloudShells.updateSettings(person, { shell: 'zsh' })).status).toBe(422);
		expect(failure(() => core.cloudShells.updateSettings(apiKey, { cpus: 2 })).status).toBe(403);
		expect(failure(() => core.cloudShells.updateSettings(viewer, { cpus: 2 })).message).toMatch(/cloudShell:use/);
	});

	test('a start takes its memory, CPUs, idle stop and disk from the settings', async () => {
		expect(core.cloudShells.updateSettings(person, { nodeId: edgeId, diskMb: 2048, memoryMb: 256, cpus: 2, idleMinutes: 5 })).toEqual({
			nodeId: edgeId,
			diskMb: 2048,
			memoryMb: 256,
			cpus: 2,
			idleMinutes: 5,
		});
		const shell = core.cloudShells.start(person);
		expect(shell).toMatchObject({ node: { id: edgeId }, diskMb: 2048, memoryMb: 256, cpus: 2, idleMinutes: 5, pending: [] });
		const workload = (await desired()).workloads.find((item) => item.id === shell.id)!;
		expect(workload).toMatchObject({ memoryMb: 256, cpus: 2, cloudShell: { diskMb: 2048 } });
		// Its own idle stop, not the 20-minute default.
		clock += 6 * 60_000;
		core.cloudShells.sweep();
		expect(core.cloudShells.state(person).shell!.status).toBe('stopped');
	});

	test('a disk grows only on a node that can grow it, and never shrinks', () => {
		core.cloudShells.updateSettings(person, { diskMb: 4096 });
		expect(core.cloudShells.state(person).shell!.pending).toEqual([
			{ message: expect.stringMatching(/grows to 4 GiB once edge runs an agent that can grow disks/), needs: 'node-update' },
		]);
		expect(core.cloudShells.start(person).diskMb).toBe(2048);
		core.cloudShells.stop(person);

		heartbeat([...caps, 'cloud-shell-resize']);
		expect(core.cloudShells.state(person).shell!.pending).toEqual([
			{ message: expect.stringMatching(/grows to 4 GiB at the next start/), needs: 'start' },
		]);
		expect(core.cloudShells.start(person).diskMb).toBe(4096);

		core.cloudShells.updateSettings(person, { diskMb: 1024, memoryMb: 512 });
		const pending = core.cloudShells.state(person).shell!.pending;
		expect(pending).toContainEqual({ message: expect.stringMatching(/grow but not shrink: reset the shell to start over with 1 GiB/), needs: 'reset' });
		expect(pending).toContainEqual({ message: expect.stringMatching(/apply when you restart the shell/), needs: 'restart' });
		core.cloudShells.stop(person);
		expect(core.cloudShells.start(person)).toMatchObject({ diskMb: 4096, memoryMb: 512 });
		core.cloudShells.stop(person);
	});

	test('refuses a start the node has no memory for', () => {
		core.cloudShells.updateSettings(person, { memoryMb: 2048 });
		expect(failure(() => core.cloudShells.start(person)).message).toMatch(/MiB of workload memory free/);
		expect(core.cloudShells.state(person).shell!.status).toBe('stopped');
		core.cloudShells.updateSettings(person, { memoryMb: 512 });
	});

	test('the settings survive a reset, and the next shell gets the smaller disk', () => {
		core.cloudShells.updateSettings(person, { diskMb: 512 });
		const old = core.cloudShells.state(person).shell!.id;
		core.cloudShells.reset(person);
		expect(core.cloudShells.state(person)).toMatchObject({ shell: null, settings: { diskMb: 512, nodeId: edgeId } });
		const next = core.cloudShells.start(person);
		expect(next.id).not.toBe(old);
		expect(next).toMatchObject({ diskMb: 512, node: { id: edgeId }, pending: [] });
		core.cloudShells.stop(person);
	});
});
