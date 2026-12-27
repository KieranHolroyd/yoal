import { afterAll, describe, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import {
	configSnapshots,
	createDb,
	databaseReplicas,
	databases,
	deployments,
	nodeCertificates,
	nodes,
	projects,
	releases,
	serviceEndpoints,
	storageInstances,
} from '@yoal/db';
import { createCore } from '../index.ts';
import { LocalObjectStore } from '../object-store.ts';
import { DesiredStateContext } from './context.ts';
import { EndpointState } from './endpoints.ts';
import { RouteState } from './routes.ts';

function countQueries<T>(sqlite: Database, fn: () => T): {
	result: T;
	queries: number;
} {
	let queries = 0;
	const origPrepare = sqlite.prepare.bind(sqlite);
	const origQuery = sqlite.query.bind(sqlite);
	const mutable = sqlite as unknown as {
		prepare: (...args: unknown[]) => unknown;
		query: (...args: unknown[]) => unknown;
	};
	mutable.prepare = (...args: unknown[]) => {
		queries++;
		return (origPrepare as (...a: unknown[]) => unknown)(...args);
	};
	mutable.query = (...args: unknown[]) => {
		queries++;
		return (origQuery as (...a: unknown[]) => unknown)(...args);
	};
	try {
		return { result: fn(), queries };
	} finally {
		mutable.prepare = origPrepare as (...a: unknown[]) => unknown;
		mutable.query = origQuery as (...a: unknown[]) => unknown;
	}
}

describe('desired-state query batching (D512, D515)', () => {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-ds-batch-'));
	const opened = createDb({ path: ':memory:' });
	const core = createCore({
		db: opened.db,
		sqlite: opened.sqlite,
		version: '0.1.0',
		config: {
			dataDir: dir,
			platformOrigin: 'https://control.test',
			contentDomain: 'sites.test',
			objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'secret-123'),
			masterKey: new Uint8Array(32).fill(7),
			siteCookieSecret: 'cookie-123',
			objectStoreSecret: 'secret-123',
			desiredAgentVersion: '0.1.0',
			features: { ...DEFAULT_FEATURES, SERVICE_ENDPOINTS: true, ENDPOINTS_GATEWAY: true, DB_AUTO_PROMOTE: true },
		},
	});

	afterAll(() => {
		opened.sqlite.close();
		rmSync(dir, { recursive: true, force: true });
	});

	test('EndpointState and RouteState avoid N+1 queries as services and deployments grow', () => {
		const caps = JSON.stringify(['endpoints-gateway', 'endpoints-gateway-networks', 'service-endpoints', 'ingress-set']);
		for (let i = 0; i < 4; i++) {
			opened.db
				.insert(nodes)
				.values({
					id: `nod_${i}`,
					name: `node-${i}`,
					mode: i === 0 ? 'edge' : 'worker',
					status: 'online',
					publicAddress: `10.0.0.${i + 1}`,
					privateAddress: `10.100.0.${i + 1}`,
					tokenHash: `tok_${i}`,
					capabilitiesJson: caps,
				})
				.run();
			opened.db
				.insert(nodeCertificates)
				.values({
					nodeId: `nod_${i}`,
					serial: `fp_${i}`,
					certPem: 'PEM',
					issuedAt: 1_000,
					expiresAt: 9_999_999_999,
				})
				.run();
		}

		for (let i = 0; i < 12; i++) {
			opened.db
				.insert(databases)
				.values({
					id: `db_${i}`,
					orgId: 'org_1',
					name: `db-${i}`,
					version: '16',
					nodeId: 'nod_1',
					hostPort: 15_000 + i,
					memoryMb: 256,
					ownerSecret: 'o',
					monitorSecret: 'm',
					createdBy: 'u_1',
					poolerEnabled: true,
					poolerPort: 16_000 + i,
				})
				.run();
			opened.db
				.insert(databaseReplicas)
				.values({
					id: `rep_${i}`,
					databaseId: `db_${i}`,
					nodeId: 'nod_2',
					hostPort: 17_000 + i,
					status: 'streaming',
					primaryGeneration: 1,
				})
				.run();
		}
		for (let i = 0; i < 4; i++) {
			opened.db
				.insert(storageInstances)
				.values({
					id: `st_${i}`,
					orgId: 'org_1',
					name: `st-${i}`,
					version: 'latest',
					nodeId: 'nod_1',
					hostPort: 18_000 + i,
					memoryMb: 256,
					rootAccessKey: 'root',
					rootSecret: 'secret',
					createdBy: 'u_1',
				})
				.run();
		}

		let epIdx = 0;
		for (const consumer of ['nod_2', 'nod_3']) {
			for (let i = 0; i < 12; i++) {
				opened.db
					.insert(serviceEndpoints)
					.values({
						id: `ep_${epIdx++}`,
						consumerNodeId: consumer,
						serviceKind: 'database',
						serviceId: `db_${i}`,
						role: i % 3 === 0 ? 'pool' : 'primary',
						localPort: 20_000 + epIdx,
						upstreamNodeId: 'nod_1',
						upstreamPort: 15_000 + i,
						version: 1,
					})
					.run();
				opened.db
					.insert(serviceEndpoints)
					.values({
						id: `ep_${epIdx++}`,
						consumerNodeId: consumer,
						serviceKind: 'database',
						serviceId: `db_${i}`,
						role: 'read',
						localPort: 23_000 + epIdx,
						upstreamNodeId: 'nod_1',
						upstreamPort: 15_000 + i,
						version: 1,
					})
					.run();
			}
			for (let i = 0; i < 4; i++) {
				opened.db
					.insert(serviceEndpoints)
					.values({
						id: `ep_${epIdx++}`,
						consumerNodeId: consumer,
						serviceKind: 'storage',
						serviceId: `st_${i}`,
						role: 'primary',
						localPort: 22_000 + epIdx,
						upstreamNodeId: 'nod_1',
						upstreamPort: 18_000 + i,
						version: 1,
					})
					.run();
			}
		}

		const ep = new EndpointState(core.ctx);
		const measuredEp = countQueries(opened.sqlite, () => {
			const providers1 = ep.serviceProvidersForNode('nod_1');
			const providers2 = ep.serviceProvidersForNode('nod_2');
			const endpoints2 = ep.serviceEndpointsForNode('nod_2');
			const read2 = ep.readEndpointsForNode('nod_2');
			return { providers1, providers2, endpoints2, read2 };
		});
		expect(measuredEp.result.providers1).toHaveLength(16);
		expect(measuredEp.result.providers2).toHaveLength(12);
		expect(measuredEp.result.endpoints2).toHaveLength(16);
		expect(measuredEp.result.read2).toHaveLength(12);
		// Both flags on (D522): database endpoints name their organisation's network, never an address.
		for (const endpoint of [...measuredEp.result.endpoints2.filter((item) => item.kind === 'database'), ...(measuredEp.result.read2 ?? [])]) {
			expect(endpoint).toMatchObject({ gatewayNetwork: 'yoal-org-org_1' });
			expect(endpoint).not.toHaveProperty('gatewayAddress');
		}
		// Every table is batch-loaded once instead of scaling with the 56 endpoints / 12 replicas.
		expect(measuredEp.queries).toBeLessThanOrEqual(15);

		const sampleWorkload = JSON.stringify({
			runtime: 'container',
			image: 'ghcr.io/example/app:latest',
			port: 3000,
			memoryMb: 256,
			cpus: 1,
			replicas: 1,
			healthPath: '/healthz',
		});
		for (let p = 0; p < 10; p++) {
			opened.db
				.insert(projects)
				.values({
					id: `prj_${p}`,
					orgId: 'org_1',
					slug: `app-${p}`,
					name: `App ${p}`,
					runtime: 'container',
					runtimeName: 'container',
					placement: 'nod_1',
					workloadJson: sampleWorkload,
					createdBy: 'u_1',
				})
				.run();
			for (let d = 0; d < 4; d++) {
				const idx = p * 4 + d;
				opened.db
					.insert(releases)
					.values({
						id: `rel_${idx}`,
						orgId: 'org_1',
						sha256: `sha_${idx}`,
						objectKey: `releases/sha_${idx}.tar`,
						storage: 'local',
						sizeBytes: 1_000,
						fileCount: 2,
						manifestJson: '[]',
						createdBy: 'u_1',
					})
					.run();
				opened.db
					.insert(configSnapshots)
					.values({
						id: `cfg_${idx}`,
						orgId: 'org_1',
						hash: `h_${idx}`,
						siteConfigJson: JSON.stringify({
							config: { spa: false, cleanUrls: true, trailingSlash: 'ignore', notFound: null },
							redirects: [],
							headers: [],
						}),
					})
					.run();
				opened.db
					.insert(deployments)
					.values({
						id: `dep_${idx}`,
						orgId: 'org_1',
						projectId: `prj_${p}`,
						releaseId: `rel_${idx}`,
						configSnapshotId: `cfg_${idx}`,
						shortId: `s${idx}`,
						runtime: 'container',
						runtimeName: 'container',
						workloadJson: sampleWorkload,
						status: 'active',
						previewHost: `app-${p}--s${idx}.sites.test`,
						createdBy: 'u_1',
					})
					.run();
			}
		}

		const edgeNode = opened.db.select().from(nodes).all().find((n) => n.id === 'nod_0')!;
		const state = new DesiredStateContext(core.ctx, edgeNode);
		// Warm log settings cache once (simulates steady-state polls).
		new RouteState(state).deploymentRoutes();
		const measuredRoutes = countQueries(opened.sqlite, () => new RouteState(state).deploymentRoutes());
		expect(measuredRoutes.result.routes).toHaveLength(40);
		// Only workloads + active deployments join (no per-deployment config_snapshots or siteSessionEpoch lookups).
		expect(measuredRoutes.queries).toBeLessThanOrEqual(4);
	});
});
