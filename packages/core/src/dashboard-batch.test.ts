import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	builds,
	databaseAttachments,
	databases,
	disks,
	domains,
	gitSources,
	nodes,
	pipelineRepositories,
	pipelineRuns,
	slugRedirects,
	storageAttachments,
	storageBuckets,
	storageInstances,
	createDb,
} from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-dashboard-batch-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(9),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});

const owner = buildPrincipal({
	kind: 'user',
	userId: 'user_owner',
	orgId: 'org_1',
	role: 'owner',
	platformAdmin: true,
});
const otherOrgOwner = buildPrincipal({
	kind: 'user',
	userId: 'user_other',
	orgId: 'org_2',
	role: 'owner',
});

// Seed an explicit org binding so IAM switches out of legacy compat mode.
core.ctx.iam.bind(owner, {
	principalType: 'user',
	principalId: owner.userId,
	roleId: 'owner',
	scope: { type: 'org' },
});
core.ctx.iam.bind(otherOrgOwner, {
	principalType: 'user',
	principalId: otherOrgOwner.userId,
	roleId: 'owner',
	scope: { type: 'org' },
});

// Instrument sqlite once to count queries during specific blocks.
let recording = false;
let queryCount = 0;
const wrapped = new WeakSet<object>();
const origQuery = opened.sqlite.query.bind(opened.sqlite);
const origPrepare = opened.sqlite.prepare.bind(opened.sqlite);
const origRun = opened.sqlite.run.bind(opened.sqlite);

function wrapStmt<T extends object>(stmt: T): T {
	if (!stmt || wrapped.has(stmt)) return stmt;
	wrapped.add(stmt);
	for (const method of ['all', 'get', 'values', 'run'] as const) {
		const fn = (stmt as Record<string, unknown>)[method];
		if (typeof fn !== 'function') continue;
		const bound = fn.bind(stmt);
		(stmt as Record<string, unknown>)[method] = (...args: unknown[]) => {
			if (recording) queryCount++;
			return bound(...args);
		};
	}
	return stmt;
}

(opened.sqlite as unknown as Record<string, unknown>).query = (sql: string) => wrapStmt(origQuery(sql));
(opened.sqlite as unknown as Record<string, unknown>).prepare = (sql: string) => wrapStmt(origPrepare(sql));
(opened.sqlite as unknown as Record<string, unknown>).run = (...args: Parameters<typeof origRun>) => {
	if (recording) queryCount++;
	return origRun(...args);
};

function countQueries<T>(fn: () => T): { result: T; queries: number } {
	queryCount = 0;
	recording = true;
	try {
		return { result: fn(), queries: queryCount };
	} finally {
		recording = false;
	}
}

const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('batched dashboard core queries', () => {
	const projectIds: string[] = [];
	const projectSlugs: string[] = [];
	let deletedProjectId = '';
	let otherOrgProjectId = '';

	test('seeds multi-project fixtures', async () => {
		for (let i = 0; i < 3; i++) {
			opened.db
				.insert(nodes)
				.values({
					id: `node_${i}`,
					name: `node-${i}`,
					tokenHash: `tok_${i}`,
					mode: i === 0 ? 'edge' : 'worker',
					status: 'online',
					canBuild: i === 0,
					sliceMemoryMb: 4096,
					sliceCpuWeight: 100,
					zone: 'default',
					createdAt: clock + i,
					updatedAt: clock + i,
				})
				.run();
			opened.db
				.insert(disks)
				.values({
					id: `dsk_${i}`,
					nodeId: `node_${i}`,
					name: `disk-${i}`,
					kind: 'filesystem',
					sourceKey: `fs:uuid-${i}`,
					mountPath: `/mnt/yoal-disks/disk-${i}`,
					fsType: 'ext4',
					remote: false,
					tier: i % 2 === 0 ? 'fast' : 'bulk',
					tierSet: true,
					status: 'ready',
					sizeBytes: 50_000_000_000,
					freeBytes: 40_000_000_000,
					createdBy: owner.userId,
					createdAt: clock,
					updatedAt: clock,
				})
				.run();
		}

		for (let p = 0; p < 12; p++) {
			clock += 100;
			const created = await core.projects.create(owner, {
				name: `Project ${p}`,
				slug: `proj-${p}`,
				runtime: 'static',
				placement: 'edge',
				productionAccess: 'public',
				previewAccess: 'platform',
			});
			projectIds.push(created.id);
			projectSlugs.push(created.slug);
			const row = core.projects.requireRow(owner, created.slug);
			if (p === 0) {
				core.environments.create(owner, row, { name: 'Staging', slug: 'staging' });
			}
			let lastDepId = '';
			for (let d = 0; d < 4; d++) {
				clock += 10;
				const dep = await core.uploads.deployInline(
					owner,
					row,
					[file('index.html', `<h1>${p}-${d}</h1>`)],
					{
						promote: d === 3,
						...(p === 0 && d === 2 ? { environment: 'staging' } : {}),
						message: `deploy ${p}-${d}`,
					},
				);
				lastDepId = dep.id;
			}
			const depRow = opened.sqlite
				.query<{ release_id: string }, [string]>('SELECT release_id FROM deployments WHERE id = ?')
				.get(lastDepId)!;
			const gitSourceId = `git_${p}`;
			opened.db
				.insert(gitSources)
				.values({
					id: gitSourceId,
					orgId: 'org_1',
					projectId: created.id,
					repoUrl: `https://github.com/example/proj-${p}`,
					branch: 'main',
					rootDir: '.',
					buildCommand: 'bun run build',
					outputDir: 'dist',
					enabled: true,
					createdBy: owner.userId,
					createdAt: clock,
					updatedAt: clock,
				})
				.run();
			for (let b = 0; b < 3; b++) {
				clock += 5;
				opened.db
					.insert(builds)
					.values({
						id: `bld_${p}_${b}`,
						orgId: 'org_1',
						projectId: created.id,
						gitSourceId,
						status: b === 0 ? 'failed' : 'succeeded',
						ref: 'main',
						releaseId: b === 0 ? null : depRow.release_id,
						deploymentId: b === 0 ? null : lastDepId,
						promote: true,
						logTail: `tail-${p}-${b}`,
						log: `full-log-${p}-${b}`,
						createdBy: owner.userId,
						createdAt: clock,
					})
					.run();
			}
			if (p < 5) {
				opened.db
					.insert(domains)
					.values({
						id: `dom_${p}`,
						orgId: 'org_1',
						projectId: created.id,
						hostname: `proj-${p}.example.com`,
						kind: 'custom',
						status: 'active',
						redirectWww: false,
						createdAt: clock,
					})
					.run();
			}
		}

		// Soft-deleted project in org_1
		const delProj = await core.projects.create(owner, {
			name: 'Deleted',
			slug: 'deleted-proj',
			runtime: 'static',
			placement: 'edge',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		deletedProjectId = delProj.id;
		const delRow = core.projects.requireRow(owner, delProj.slug);
		await core.uploads.deployInline(owner, delRow, [file('index.html', 'bye')], { promote: true });
		await core.projects.softDelete(owner, delProj.slug);

		// Project in org_2
		const other = await core.projects.create(otherOrgOwner, {
			name: 'Other Org',
			slug: 'other-org-app',
			runtime: 'static',
			placement: 'edge',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		otherOrgProjectId = other.id;
		const otherRow = core.projects.requireRow(otherOrgOwner, other.slug);
		await core.uploads.deployInline(otherOrgOwner, otherRow, [file('index.html', 'org2')], { promote: true });

		// Databases + storage attached to proj-0 and proj-1
		for (let i = 0; i < 4; i++) {
			const dbId = `db_${i}`;
			opened.db
				.insert(databases)
				.values({
					id: dbId,
					orgId: 'org_1',
					name: `db-${i}`,
					engine: 'postgres',
					version: '16',
					variant: 'standard',
					nodeId: `node_${i % 3}`,
					diskId: `dsk_${i % 3}`,
					hostPort: 15432 + i,
					memoryMb: 512,
					cpus: 1,
					storageMb: 4096,
					ownerSecret: 'sealed',
					monitorSecret: 'sealed',
					status: 'running',
					createdBy: owner.userId,
					createdAt: clock,
					updatedAt: clock,
				})
				.run();
			if (i < 2) {
				opened.db
					.insert(databaseAttachments)
					.values({
						id: `dba_${i}`,
						orgId: 'org_1',
						databaseId: dbId,
						projectId: projectIds[i]!,
						envPrefix: 'DATABASE',
						createdBy: owner.userId,
						createdAt: clock,
					})
					.run();
			}

			const stId = `stg_${i}`;
			opened.db
				.insert(storageInstances)
				.values({
					id: stId,
					orgId: 'org_1',
					name: `store-${i}`,
					engine: 'rustfs',
					version: 'latest',
					nodeId: `node_${i % 3}`,
					diskId: `dsk_${i % 3}`,
					hostPort: 19000 + i,
					memoryMb: 512,
					cpus: 1,
					storageMb: 4096,
					rootAccessKey: `AK${i}`,
					rootSecret: 'sealed',
					status: 'running',
					createdBy: owner.userId,
					createdAt: clock,
					updatedAt: clock,
				})
				.run();
			opened.db
				.insert(storageBuckets)
				.values({
					id: `bkt_${i}`,
					orgId: 'org_1',
					storageId: stId,
					name: `bucket-${i}`,
					access: 'private',
					createdBy: owner.userId,
					createdAt: clock,
				})
				.run();
			if (i < 2) {
				opened.db
					.insert(storageAttachments)
					.values({
						id: `sta_${i}`,
						orgId: 'org_1',
						storageId: stId,
						projectId: projectIds[i]!,
						envPrefix: 'S3',
						grantsJson: JSON.stringify([{ bucket: `bucket-${i}`, actions: ['read'] }]),
						accessKeyId: `SK${i}`,
						secretSealed: 'sealed',
						createdBy: owner.userId,
						createdAt: clock,
					})
					.run();
			}
		}

		expect(projectIds).toHaveLength(12);
	});

	test('deployments.listForProjects matches per-project list() with constant query count', () => {
		const expected = projectSlugs
			.flatMap((slug) => core.deployments.list(owner, core.projects.requireRow(owner, slug), { limit: 2 }))
			.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

		const { result: batched, queries } = countQueries(() =>
			core.deployments.listForProjects(owner, [...projectIds, deletedProjectId, otherOrgProjectId], {
				perProject: 2,
			}),
		);

		expect(batched).toEqual(expected);
		expect(batched).toHaveLength(24);
		expect(batched.some((d) => d.projectId === deletedProjectId || d.projectId === otherOrgProjectId)).toBe(false);
		expect(batched.some((d) => d.environmentSlug === 'staging')).toBe(true);
		// Projects fetch + 1 windowed deployment/release/env join + IAM version/binding checks
		expect(queries).toBeLessThanOrEqual(8);

		const capped = core.deployments.listForProjects(owner, projectIds, { perProject: 2, limit: 10 });
		expect(capped).toHaveLength(10);
		expect(capped).toEqual(expected.slice(0, 10));
	});

	test('deployments.listForProjects enforces per-project IAM for guests, custom roles and scoped keys', () => {
		// Guest with project-scoped viewer binding on project 0 only
		const guest = buildPrincipal({ kind: 'user', userId: 'user_guest_dep', orgId: 'org_1', role: 'guest' });
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: guest.userId,
			roleId: 'viewer',
			scope: { type: 'project', id: projectIds[0]! },
		});
		const guestDeps = core.deployments.listForProjects(guest, projectIds, { perProject: 5 });
		expect(guestDeps.length).toBe(4);
		expect(new Set(guestDeps.map((d) => d.projectId))).toEqual(new Set([projectIds[0]!]));

		// Custom role with project:read but NOT deployment:read
		const noDepRole = core.ctx.iam.createRole(owner, {
			name: 'projects-only',
			permissions: ['project:read'],
		});
		const limited = buildPrincipal({ kind: 'user', userId: 'user_no_dep', orgId: 'org_1', role: 'viewer' });
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: limited.userId,
			roleId: noDepRole.id,
			scope: { type: 'org' },
		});
		expect(core.deployments.listForProjects(limited, projectIds, { perProject: 5 })).toEqual([]);

		// Credential restriction narrowing an owner to project 1 only
		const narrowed = {
			...buildPrincipal({
				kind: 'user',
				userId: owner.userId,
				orgId: 'org_1',
				role: 'owner',
			}),
			restriction: { resources: [`project:${projectIds[1]!}`] },
		};
		const narrowedDeps = core.deployments.listForProjects(narrowed, projectIds, { perProject: 5 });
		expect(narrowedDeps.length).toBe(4);
		expect(new Set(narrowedDeps.map((d) => d.projectId))).toEqual(new Set([projectIds[1]!]));
	});

	test('builds.listForProjects matches per-project list(), preserves readable flag and IAM, with constant queries', () => {
		const expected = projectSlugs
			.flatMap((slug) => core.builds.list(owner, core.projects.requireRow(owner, slug), { limit: 2 }))
			.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

		const { result: batched, queries } = countQueries(() =>
			core.builds.listForProjects(owner, [...projectIds, deletedProjectId, otherOrgProjectId], {
				perProject: 2,
			}),
		);

		expect(batched.readable).toBe(true);
		expect(batched.builds).toEqual(expected);
		expect(batched.builds).toHaveLength(24);
		expect(batched.builds.every((b) => b.logTail?.startsWith('tail-'))).toBe(true);
		expect(queries).toBeLessThanOrEqual(8);

		// Empty list is readable
		expect(core.builds.listForProjects(owner, [])).toEqual({ builds: [], readable: true });

		// Guest bound only to project 2
		const guest = buildPrincipal({ kind: 'user', userId: 'user_guest_bld', orgId: 'org_1', role: 'guest' });
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: guest.userId,
			roleId: 'viewer',
			scope: { type: 'project', id: projectIds[2]! },
		});
		const guestBuilds = core.builds.listForProjects(guest, projectIds, { perProject: 10 });
		expect(guestBuilds.readable).toBe(true);
		expect(guestBuilds.builds).toHaveLength(3);
		expect(new Set(guestBuilds.builds.map((b) => b.projectId))).toEqual(new Set([projectIds[2]!]));

		// Principal without build:read gets readable: false
		const noBuildRole = core.ctx.iam.createRole(owner, {
			name: 'no-builds',
			permissions: ['project:read', 'deployment:read'],
		});
		const limited = buildPrincipal({ kind: 'user', userId: 'user_no_bld', orgId: 'org_1', role: 'viewer' });
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: limited.userId,
			roleId: noBuildRole.id,
			scope: { type: 'org' },
		});
		expect(core.builds.listForProjects(limited, projectIds, { perProject: 10 })).toEqual({
			builds: [],
			readable: false,
		});
	});

	test('environments.rowsForProjects matches environments.rows() in one query', () => {
		const { result: map, queries } = countQueries(() => core.environments.rowsForProjects(projectIds));
		expect(queries).toBe(1);
		for (const id of projectIds) {
			expect(map.get(id) ?? []).toEqual(core.environments.rows(id));
		}
		expect(map.get(projectIds[0]!)?.map((e) => e.slug)).toEqual(['production', 'staging']);
	});

	test('batched databases.list, storage.list, domains.list, nodes.list and disks.overview preserve exact views and IAM', () => {
		// Parity with single-item get() for databases and storage
		const dbs = core.databases.list(owner);
		expect(dbs).toHaveLength(4);
		for (const db of dbs) {
			expect(db).toEqual(core.databases.get(owner, db.name));
		}

		const stores = core.storage.list(owner);
		expect(stores).toHaveLength(4);
		for (const st of stores) {
			expect(st).toEqual(core.storage.get(owner, st.name));
		}

		// Guest bound only to project 0 sees only db-0 and store-0 (via attachment)
		const guest = buildPrincipal({ kind: 'user', userId: 'user_guest_data', orgId: 'org_1', role: 'guest' });
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: guest.userId,
			roleId: 'viewer',
			scope: { type: 'project', id: projectIds[0]! },
		});
		expect(core.databases.list(guest).map((d) => d.name)).toEqual(['db-0']);
		expect(core.storage.list(guest).map((s) => s.name)).toEqual(['store-0']);
		expect(core.domains.list(guest).map((d) => d.hostname)).toEqual(['proj-0.example.com']);

		// Disks overview holds matches per-disk holds()
		const overview = core.disks.overview(owner);
		expect(overview.nodes).toHaveLength(3);
		const dsk0 = overview.nodes.flatMap((n) => n.disks).find((d) => d.id === 'dsk_0');
		expect(dsk0?.holds).toContain('database db-0');
		expect(dsk0?.holds).toContain('object storage store-0');
	});

	test('accessPolicies.list, listServiceTokensByPolicy and edgeSettingsBatch run in constant queries with exact parity', () => {
		const policyIds: string[] = [];
		for (let i = 0; i < 8; i++) {
			const policy = core.accessPolicies.create(owner, {
				name: `Batch policy ${i}`,
				scope: i < 4 ? { type: 'org' } : { type: 'project', id: projectIds[i % projectIds.length]! },
				rules: [
					{ idx: 0, action: 'allow', matcher: { type: 'emailDomain', domain: `team${i}.test` } },
					{ idx: 1, action: 'deny', matcher: { type: 'anyMember' } },
				],
			});
			core.accessPolicies.createServiceToken(owner, policy.id, { name: `tok-${i}-a`, header: 'x-service-token' });
			core.accessPolicies.createServiceToken(owner, policy.id, { name: `tok-${i}-b`, header: 'x-service-token' });
			policyIds.push(policy.id);
		}

		const { result: listed, queries: listQueries } = countQueries(() => core.accessPolicies.list(owner));
		expect(listed).toHaveLength(8);
		expect(listQueries).toBeLessThanOrEqual(5);
		for (const policy of listed) {
			expect(policy).toEqual(core.accessPolicies.get(owner, policy.id));
		}

		const { result: tokensByPolicy, queries: tokenQueries } = countQueries(() =>
			core.accessPolicies.listServiceTokensByPolicy(owner, policyIds),
		);
		expect(tokenQueries).toBeLessThanOrEqual(5);
		for (const id of policyIds) {
			expect(tokensByPolicy.get(id)).toEqual(core.accessPolicies.listServiceTokens(owner, id));
		}

		// Guest bound only to project 0 only receives tokens for policies it can read.
		const guest = buildPrincipal({ kind: 'user', userId: 'user_guest_policy', orgId: 'org_1', role: 'guest' });
		core.ctx.iam.bind(owner, {
			principalType: 'user',
			principalId: guest.userId,
			roleId: 'viewer',
			scope: { type: 'project', id: projectIds[0]! },
		});
		const guestTokens = core.accessPolicies.listServiceTokensByPolicy(guest, policyIds);
		for (const id of guestTokens.keys()) {
			expect(core.accessPolicies.get(guest, id).id).toBe(id);
		}
		expect(guestTokens.size).toBeLessThan(policyIds.length);

		// edgeSettingsBatch matches single-policy edgeSettings in 3 queries.
		const { result: batchSettings, queries: edgeQueries } = countQueries(() =>
			core.accessPolicies.edgeSettingsBatch(policyIds),
		);
		expect(edgeQueries).toBe(3);
		for (const id of policyIds) {
			expect(batchSettings.get(id)).toEqual(core.accessPolicies.edgeSettings(id));
		}
	});

	test('pipelines.listRepositories matches getRepository with constant query count', () => {
		for (let i = 0; i < 8; i++) {
			const repoId = `prp_batch_${i}`;
			opened.db
				.insert(pipelineRepositories)
				.values({
					id: repoId,
					orgId: 'org_1',
					name: `batch-repo-${i}`,
					cloneUrl: `https://github.com/acme/batch-repo-${i}.git`,
					provider: 'github',
					defaultBranch: 'main',
					enabled: true,
					nextRunNumber: 4,
					schedulesJson: '[]',
					minIsolationJson: '{"trusted":"container","untrusted":"vm"}',
					createdBy: owner.userId,
					createdAt: clock,
					updatedAt: clock,
				})
				.run();
			for (let n = 1; n <= 3; n++) {
				opened.db
					.insert(pipelineRuns)
					.values({
						id: `prn_batch_${i}_${n}`,
						orgId: 'org_1',
						repositoryId: repoId,
						number: n,
						workflowName: 'CI',
						workflowPath: '.yoal/workflows/ci.yml',
						event: 'push',
						ref: 'refs/heads/main',
						sha: `sha_${i}_${n}`,
						title: `Run ${n}`,
						actor: 'dev',
						trust: 'trusted',
						status: 'completed',
						conclusion: 'success',
						workflowJson: '{}',
						createdAt: clock + n * 1000,
					})
					.run();
			}
		}

		const { result: repos, queries: queriesFor8 } = countQueries(() => core.pipelines.listRepositories(owner));
		expect(repos).toHaveLength(8);
		expect(queriesFor8).toBeLessThanOrEqual(10);
		for (const repo of repos) {
			expect(repo).toEqual(core.pipelines.getRepository(owner, repo.name));
			expect(repo.lastRun?.number).toBe(3);
		}
		// Warm IAM cache: doubling the repository count keeps the query count identical (O(1)).
		const { queries: warmFor8 } = countQueries(() => core.pipelines.listRepositories(owner));
		for (let i = 8; i < 16; i++) {
			const repoId = `prp_batch_${i}`;
			opened.db
				.insert(pipelineRepositories)
				.values({
					id: repoId,
					orgId: 'org_1',
					name: `batch-repo-${i}`,
					cloneUrl: `https://github.com/acme/batch-repo-${i}.git`,
					provider: 'github',
					defaultBranch: 'main',
					enabled: true,
					nextRunNumber: 2,
					schedulesJson: '[]',
					minIsolationJson: '{}',
					createdBy: owner.userId,
					createdAt: clock,
					updatedAt: clock,
				})
				.run();
			opened.db
				.insert(pipelineRuns)
				.values({
					id: `prn_batch_${i}_1`,
					orgId: 'org_1',
					repositoryId: repoId,
					number: 1,
					workflowName: 'CI',
					workflowPath: '.yoal/workflows/ci.yml',
					event: 'push',
					ref: 'refs/heads/main',
					sha: `sha_${i}_1`,
					title: 'Run 1',
					actor: 'dev',
					trust: 'trusted',
					status: 'completed',
					conclusion: 'success',
					workflowJson: '{}',
					createdAt: clock + 1000,
				})
				.run();
		}
		const { result: repos16, queries: warmFor16 } = countQueries(() => core.pipelines.listRepositories(owner));
		expect(repos16).toHaveLength(16);
		expect(warmFor16).toBe(warmFor8);
	});

	test('projects.redirects runs in a single joined query regardless of redirect count', () => {
		for (let i = 0; i < 12; i++) {
			opened.db
				.insert(slugRedirects)
				.values({
					id: `srd_batch_${i}`,
					orgId: 'org_1',
					fromSlug: `legacy-slug-${i}`,
					projectId: projectIds[i % projectIds.length]!,
					expiresAt: clock + 86_400_000,
					createdAt: clock,
				})
				.run();
		}
		const { result: list, queries } = countQueries(() => core.projects.redirects('org_1'));
		expect(list).toHaveLength(12);
		expect(queries).toBe(1);
		expect(list[0]?.from).toBe('legacy-slug-0.sites.test');
	});

	test('desiredState route assembly does not add per-deployment config or site-key queries', async () => {
		const rawToken = 'edge-batch-desired-state-token';
		const tokenHash = new Bun.CryptoHasher('sha256').update(rawToken).digest('hex');
		opened.sqlite.run("UPDATE nodes SET token_hash = ? WHERE id = 'node_0'", [tokenHash]);
		// Warm caches once before measuring.
		await core.nodes.desiredState(rawToken);

		const measureAsync = async <T>(fn: () => Promise<T>) => {
			queryCount = 0;
			recording = true;
			try {
				return { result: await fn(), queries: queryCount };
			} finally {
				recording = false;
			}
		};

		const before = await measureAsync(() => core.nodes.desiredState(rawToken));
		expect(before.result.routes.length).toBeGreaterThan(20);
		// Deploy 3 more active deployments across existing projects; desiredState must keep O(1) queries.
		for (let i = 0; i < 3; i++) {
			clock += 10;
			const row = core.projects.requireRow(owner, `proj-${i}`);
			await core.uploads.deployInline(owner, row, [file('index.html', `<h1>extra ${i}</h1>`)], {});
		}
		const after = await measureAsync(() => core.nodes.desiredState(rawToken));
		expect(after.result.routes.length).toBe(before.result.routes.length + 3);
		expect(after.queries).toBe(before.queries);
	});
});
