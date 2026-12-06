import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { createDb, deployments, nodes, releaseCommandRuns, releases, workloadReplicas, workloads } from '@yoal/db';
import { DEFAULT_FEATURES, workloadSpecSchema, type FeatureFlags } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { RELEASE_START_WINDOW_MS, ReleaseCommandScheduler } from './release-commands.ts';

/**
 * HA-PLAN H25 / invariant I16: one release-command attempt per release, leased to one node with a
 * start deadline; a failure frees the lease for a retry, a success closes it, and a lost node turns
 * into `timeout` with an unknown outcome that is never retried automatically.
 */

const dir = mkdtempSync(join(tmpdir(), 'yoal-w1-release-commands-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const spec = workloadSpecSchema.parse({
	runtime: 'process',
	command: ['bun', 'run', 'start'],
	port: 3000,
	replicas: 1,
	release: { command: ['bin/migrate'] },
});

let clock = 1_000_000_000;

/** A heartbeat result with the fields the agent always sends. */
const result = (
	runId: string,
	releaseId: string,
	status: 'failed' | 'running' | 'succeeded' | 'timeout',
	extra: { exitCode?: number | null; error?: string | null; startedAt?: number | null; finishedAt?: number | null } = {},
) => ({ runId, releaseId, status, exitCode: null, startedAt: null, finishedAt: null, error: null, ...extra });

function makeCore(features: Partial<FeatureFlags> = {}) {
	const opened = createDb({ path: ':memory:' });
	const core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'site-cookie-secret-123',
			objectStoreSecret: 'object-secret-123',
			desiredAgentVersion: '0.1.0',
			features: { ...DEFAULT_FEATURES, RELEASE_PHASE: true, ...features },
			now: () => clock,
		},
	});
	return { core, close: () => opened.sqlite.close() };
}

async function fixture(options: { capabilities?: string[]; online?: boolean } = {}) {
	clock = 1_000_000_000;
	const { core, close } = makeCore();
	const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, 'node-a').token, name: 'node-a' });
	core.ctx.db
		.update(nodes)
		.set({
			status: options.online === false ? 'offline' : 'online',
			capabilitiesJson: JSON.stringify(options.capabilities ?? ['release-phase']),
			lastHeartbeatAt: clock,
		})
		.where(eq(nodes.id, node.nodeId))
		.run();
	const project = await core.projects.create(principal, {
		name: 'app',
		slug: 'app',
		runtime: 'process',
		placement: node.nodeId,
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	const row = core.projects.requireRow(principal, 'app');
	core.ctx.db
		.insert(workloads)
		.values({
			id: 'wl_1',
			orgId: 'org_1',
			projectId: project.id,
			deploymentId: 'dep_0',
			nodeId: node.nodeId,
			runtime: 'process',
			runtimeName: 'process',
			status: 'running',
			specJson: JSON.stringify(spec),
			memoryMb: 256,
			cpus: 1,
		})
		.run();
	// The app has a second copy on another node; the release command may run on either.
	core.ctx.db
		.insert(workloadReplicas)
		.values({ id: 'wr_1', workloadId: 'wl_1', projectId: project.id, nodeId: node.nodeId, replicaIndex: 0, status: 'running' })
		.run();

	let counter = 0;
	const deployment = (env: Record<string, string>) => {
		const id = `dep_${++counter}`;
		core.ctx.db
			.insert(deployments)
			.values({
				id,
				orgId: 'org_1',
				projectId: project.id,
				releaseId: `rel_${counter}`,
				configSnapshotId: `cfgsnap_${counter}`,
				shortId: `short${counter}`,
				environmentId: null,
				runtime: 'process',
				runtimeName: 'process',
				workloadJson: JSON.stringify({ ...spec, env }),
				status: 'active',
				previewHost: `app--short${counter}.sites.test`,
				pinned: false,
				nodeId: node.nodeId,
				createdBy: principal.userId,
				createdAt: clock,
				activatedAt: clock,
			})
			.run();
		core.ctx.db
			.insert(releases)
			.values({
				id: `rel_${counter}`,
				orgId: 'org_1',
				sha256: `sha${counter}`,
				objectKey: `releases/sha${counter}`,
				storage: 'local',
				sizeBytes: 1,
				fileCount: 1,
				manifestJson: '[]',
				createdBy: principal.userId,
				createdAt: clock,
			})
			.run();
		return id;
	};
	const schedule = (releaseId: string, command = ['bin/migrate']) =>
		core.releaseCommands.schedule({
			releaseId,
			orgId: 'org_1',
			projectId: project.id,
			workloadId: 'wl_1',
			spec: { command, timeoutSeconds: 30 },
			createdBy: null,
		});
	return { core, close, node: node.nodeId, project: row, deployment, schedule };
}

describe('release-command lease (I16)', () => {
	test('a late success under a partition never revives the run or opens the gate', async () => {
		const { core, close, deployment, node, schedule } = await fixture();
		const releaseId = deployment({});
		const run = schedule(releaseId);
		const row = core.ctx.db.select().from(releaseCommandRuns).where(eq(releaseCommandRuns.id, run.id)).get()!;
		clock = ReleaseCommandScheduler.leaseExpiresAt(row)!;
		core.releaseCommands.tick(clock);
		// The command did run on the node; its result arrives after the lease was declared lost.
		core.releaseCommands.recordResults(node, [{ runId: run.id, releaseId, status: 'succeeded', exitCode: 0 }]);
		expect(core.releaseCommands.gate(releaseId).state).toBe('failed');
		const kept = core.ctx.db.select().from(releaseCommandRuns).where(eq(releaseCommandRuns.id, run.id)).get()!;
		expect(kept.status).toBe('timeout');
		expect(kept.error).toContain('later reported "succeeded"');
		// A retry is a new attempt, and only a person starts it.
		const retry = schedule(releaseId);
		expect(retry.id).not.toBe(run.id);
		expect(retry.attempt).toBe(2);
		close();
	});

	test('the lease write itself refuses a second leased run for one app, whatever a stale read saw', async () => {
		const { core, close, deployment, node, schedule } = await fixture();
		const first = schedule(deployment({}));
		const b = schedule(deployment({}));
		const c = schedule(deployment({}));
		core.releaseCommands.recordResults(node, [result(first.id, first.releaseId, 'failed', { exitCode: 1 })]);
		// A second writer (a promoted standby) leases c between this writer's busy check and its UPDATE.
		const scheduler = core.releaseCommands as unknown as { pickNode: (workloadId: string, now: number) => string | null; lease: (row: unknown, now: number) => void };
		const pick = scheduler.pickNode.bind(scheduler);
		scheduler.pickNode = (workloadId, now) => {
			core.ctx.db.update(releaseCommandRuns).set({ nodeId: node, startBy: now + RELEASE_START_WINDOW_MS }).where(eq(releaseCommandRuns.id, c.id)).run();
			return pick(workloadId, now);
		};
		scheduler.lease(core.ctx.db.select().from(releaseCommandRuns).where(eq(releaseCommandRuns.id, b.id)).get(), clock);
		const leased = core.ctx.db.select().from(releaseCommandRuns).all().filter((row) => row.nodeId !== null && (row.status === 'queued' || row.status === 'running'));
		expect(leased.map((row) => row.id)).toEqual([c.id]);
		close();
	});
});
