import { aiServers, databaseReplicas, databases, nodeCertificates, nodes, serviceEndpoints, storageInstances } from '@yoal/db';
import {
	CONTAINER_GATEWAY_ADDRESS,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	GATEWAY_NETWORKS_MAX,
	databaseReplicaReadable,
	DEFAULT_WORKLOAD_NETWORK,
	orgNetworkName,
	endpointTrustMode,
	type EndpointTrustMode,
	type ReadEndpoint,
	type ServiceEndpoint,
	type ServiceProvider,
	type WorkloadDesired,
	workloadNetworkName,
} from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { featureEnabled } from '../config.ts';
import { nodeCapabilityList } from '../capability-gate.ts';
import type { FleetNode } from './context.ts';

type NodeSummary = Pick<FleetNode, 'id' | 'privateAddress' | 'capabilitiesJson'>;
type EndpointRow = typeof serviceEndpoints.$inferSelect;
type DatabaseSummary = {
	id: string;
	orgId: string;
	engine: typeof databases.$inferSelect.engine;
	nodeId: string;
	hostPort: number;
	poolerPort: number | null;
	primaryGeneration: number;
	deletedAt: number | null;
};
type ReplicaSummary = {
	id: string;
	databaseId: string;
	nodeId: string;
	hostPort: number | null;
	status: typeof databaseReplicas.$inferSelect.status;
	primaryGeneration: number;
	removingAt: number | null;
};

/**
 * Endpoints and attachments (C2, H24): the loopback endpoints a node's apps dial for services on
 * other nodes — or, with the endpoint gateway, on their own — and the overlay listeners a node runs
 * for the services it hosts.
 *
 * One instance lives for one desired-state pull (D515), so node metadata, certificates, endpoints,
 * service ports, replicas, parsed capabilities and provider trust modes are batch-loaded once and
 * reused across providers, endpoints, read endpoints and replica links instead of issuing N+1 queries.
 */
export class EndpointState {
	#nodesById: Map<string, NodeSummary> | null = null;
	readonly #capsByNodeId = new Map<string, string[]>();
	#certSerialByNodeId: Map<string, string> | null = null;
	#endpoints: EndpointRow[] | null = null;
	#endpointsByUpstream: Map<string, EndpointRow[]> | null = null;
	#endpointsByConsumer: Map<string, EndpointRow[]> | null = null;
	#databaseConsumersByDbId: Map<string, string[]> | null = null;
	#databasesById: Map<string, DatabaseSummary> | null = null;
	#storagePortById: Map<string, number> | null = null;
	#aiServerPortById: Map<string, number> | null = null;
	#replicasLoaded = false;
	#replicaById = new Map<string, ReplicaSummary>();
	#replicasByDbId = new Map<string, ReplicaSummary[]>();
	#activeReplicasByNodeId = new Map<string, ReplicaSummary[]>();
	#replicaConsumersByPrimaryNodeId: Map<string, string[]> | null = null;
	readonly #trustByProvider = new Map<string, EndpointTrustMode>();

	constructor(
		private readonly ctx: CoreContext,
		fleetNodes?: readonly NodeSummary[],
	) {
		if (fleetNodes) {
			this.#nodesById = new Map(fleetNodes.map((node) => [node.id, node]));
		}
	}

	/** Whether this node gets H24's same-node and gateway fields. */
	gatewayAt(nodeId: string): boolean {
		if (!featureEnabled(this.ctx.config, 'ENDPOINTS_GATEWAY') || !featureEnabled(this.ctx.config, 'SERVICE_ENDPOINTS')) return false;
		const node = this.nodesById().get(nodeId);
		return node ? this.capabilitiesOf(node).includes(ENDPOINTS_GATEWAY_CAPABILITY) : false;
	}

	/**
	 * Provider-side overlay listeners for services this node hosts (C2), plus the listeners read
	 * replicas on other nodes stream through (C7). The agent keeps one listener per port, so every
	 * consumer of a port is merged into that listener's allowlist: emitting one provider per
	 * consumer used to leave all but the last consumer node refused.
	 */
	serviceProvidersForNode(nodeId: string): ServiceProvider[] {
		const node = this.nodesById().get(nodeId);
		if (!node?.privateAddress) return [];
		const gateway = this.gatewayAt(nodeId);
		const rows = (this.endpointsByUpstream().get(nodeId) ?? [])
			// A same-node consumer dials the service's loopback port directly; no overlay listener.
			.filter((row) => row.role !== 'read' && row.consumerNodeId !== nodeId);
		const byPort = new Map<number, ServiceProvider>();
		const add = (provider: ServiceProvider): void => {
			const current = byPort.get(provider.listenPort);
			if (!current) {
				byPort.set(provider.listenPort, { ...provider, allowedClientFingerprints: [...provider.allowedClientFingerprints] });
				return;
			}
			// Two services can never share a host port on one node, so the target agrees.
			for (const fingerprint of provider.allowedClientFingerprints)
				if (!current.allowedClientFingerprints.includes(fingerprint)) current.allowedClientFingerprints.push(fingerprint);
			for (const client of provider.allowedClientNodeIds ?? [])
				if (!current.allowedClientNodeIds?.includes(client)) current.allowedClientNodeIds?.push(client);
		};
		if (rows.length > 0) {
			const certs = this.certSerialByNodeId();
			const trust = gateway ? this.trustForProvider(nodeId) : undefined;
			const hasDatabaseRows = rows.some((row) => row.serviceKind === 'database');
			const hasStorageRows = rows.some((row) => row.serviceKind === 'storage');
			const hasAiRows = rows.some((row) => row.serviceKind === 'ai');
			const dbs = hasDatabaseRows ? this.databasesById() : null;
			const storagePorts = hasStorageRows ? this.storagePortById() : null;
			const aiPorts = hasAiRows ? this.aiServerPortById() : null;
			if (hasDatabaseRows) this.ensureReplicasLoaded();
			for (const row of rows) {
				const targetPort =
					row.serviceKind === 'database'
						? row.role === 'pool'
							? dbs!.get(row.serviceId)?.poolerPort
							: (this.#replicaById.get(row.serviceId)?.hostPort ?? dbs!.get(row.serviceId)?.hostPort)
						: row.serviceKind === 'storage'
							? storagePorts!.get(row.serviceId)
							: aiPorts!.get(row.serviceId);
				if (!targetPort) continue;
				const consumerSerial = certs.get(row.consumerNodeId);
				// The primary's listener is also the replication listener: a replica on another node is
				// a client of the same port and must be in the install-ca allowlist (H24, C7).
				const replicaClients = row.serviceKind === 'database' ? this.replicaClientIds(row.serviceId, nodeId) : [];
				add({
					id: `svp_${row.id}`.slice(0, 100),
					listenAddress: node.privateAddress,
					listenPort: row.upstreamPort,
					targetPort,
					allowedClientFingerprints: consumerSerial ? [consumerSerial] : [],
					...(gateway
						? { clientAuth: trust!, allowedClientNodeIds: [...new Set([row.consumerNodeId, ...replicaClients])] }
						: {}),
				});
			}
		}
		for (const provider of this.ctx.databaseReplicas.providersForNode(nodeId, node.privateAddress)) add(provider);
		// HA-PLANES H31 / W11: when automatic failover is enabled, pre-provision standby overlay
		// providers on replica nodes for every database that has consumer endpoints, so a replica
		// that promotes itself while the control plane is offline is immediately dialable over mTLS.
		if (featureEnabled(this.ctx.config, 'DB_AUTO_PROMOTE')) {
			this.ensureReplicasLoaded();
			const replicasHere = this.#activeReplicasByNodeId.get(nodeId) ?? [];
			if (replicasHere.length > 0) {
				const trust = gateway ? this.trustForProvider(nodeId) : undefined;
				const certs = this.certSerialByNodeId();
				const consumersByDb = this.databaseConsumersByDbId();
				for (const replica of replicasHere) {
					if (!replica.hostPort) continue;
					const consumers = consumersByDb.get(replica.databaseId);
					if (!consumers || consumers.length === 0) continue;
					const consumerIds = [...new Set(consumers)];
					const fingerprints: string[] = [];
					for (const cid of consumerIds) {
						const serial = certs.get(cid);
						if (serial) fingerprints.push(serial);
					}
					add({
						id: `svp_stby_${replica.id}`.slice(0, 100),
						listenAddress: node.privateAddress,
						listenPort: replica.hostPort,
						targetPort: replica.hostPort,
						allowedClientFingerprints: fingerprints,
						...(gateway ? { clientAuth: trust!, allowedClientNodeIds: consumerIds } : {}),
					});
				}
			}
		}
		return [...byPort.values()]
			.map((provider) => ({
				...provider,
				allowedClientFingerprints: [...provider.allowedClientFingerprints].sort(),
				...(provider.allowedClientNodeIds ? { allowedClientNodeIds: [...provider.allowedClientNodeIds].sort() } : {}),
			}))
			.sort((a, b) => a.listenPort - b.listenPort);
	}

	/**
	 * Where containers reach a database's endpoint (D522): the gateway of the owning organisation's
	 * network, and of no other, so the endpoint guard keeps every other organisation out. The node
	 * looks the address up. Only databases have consumers in containers here; an app dials storage,
	 * brokers and AI servers without the gateway. With `ORG_NETWORKS` off every container is on one
	 * network, and the fixed address stays beside it for an agent that does not look it up.
	 */
	private gatewayFor(databaseId: string | null): { gatewayNetwork?: string; gatewayAddress?: string } {
		const isolated = featureEnabled(this.ctx.config, 'ORG_NETWORKS');
		if (!isolated)
			return { gatewayAddress: CONTAINER_GATEWAY_ADDRESS, ...(databaseId ? { gatewayNetwork: DEFAULT_WORKLOAD_NETWORK } : {}) };
		if (!databaseId) return {};
		this.ensureReplicasLoaded();
		// A C7 replica endpoint names the replica; its database decides the organisation.
		const database = this.databasesById().get(this.#replicaById.get(databaseId)?.databaseId ?? databaseId);
		return database ? { gatewayNetwork: orgNetworkName(database.orgId) } : {};
	}

	/** Consumer-side loopback endpoints for this node's attachments (C2, H24). */
	serviceEndpointsForNode(nodeId: string): ServiceEndpoint[] {
		const gateway = this.gatewayAt(nodeId);
		const rows = (this.endpointsByConsumer().get(nodeId) ?? [])
			// `read` endpoints are a separate desired-state list, so an older agent never sees one.
			.filter((row) => row.role !== 'read' && (gateway || row.role === 'primary'));
		if (rows.length === 0) return [];
		const nodesById = this.nodesById();
		const certs = this.certSerialByNodeId();
		return rows
			.map((row) => {
				const upstream = nodesById.get(row.upstreamNodeId);
				const sameNode = row.consumerNodeId === row.upstreamNodeId;
				return {
					id: row.id,
					kind: row.serviceKind,
					serviceId: row.serviceId,
					localPort: row.localPort,
					upstream: {
						nodeId: row.upstreamNodeId,
						// A same-node endpoint dials the service's loopback directly, so it also works
						// before the overlay exists (a single node with the flag on).
						address: sameNode ? '127.0.0.1' : (upstream?.privateAddress ?? null),
						port: row.upstreamPort,
					},
					// A same-node endpoint dials the service's own loopback port: that listener
					// presents the service's certificate, not the node identity, so the forwarder
					// passes the connection through with no node TLS (and no client certificate).
					tlsFingerprint: sameNode ? null : (certs.get(row.upstreamNodeId) ?? null),
					...(gateway
						? {
								role: row.role === 'pool' ? ('pool' as const) : ('primary' as const),
								...this.gatewayFor(row.serviceKind === 'database' ? row.serviceId : null),
								...(sameNode ? {} : { trust: this.trustForProvider(row.upstreamNodeId) }),
								version: row.version,
							}
						: {}),
				};
			})
			.sort((a, b) => a.localPort - b.localPort);
	}

	/** Stable read endpoints (23000–23999) that follow a database's readable replicas (H24, G11). */
	readEndpointsForNode(nodeId: string): ReadEndpoint[] | undefined {
		if (!this.gatewayAt(nodeId)) return undefined;
		const rows = (this.endpointsByConsumer().get(nodeId) ?? []).filter((row) => row.role === 'read');
		if (rows.length === 0) return undefined;
		const nodesById = this.nodesById();
		const certs = this.certSerialByNodeId();
		const dbs = this.databasesById();
		this.ensureReplicasLoaded();
		const endpoints: ReadEndpoint[] = [];
		for (const row of rows) {
			const database = dbs.get(row.serviceId);
			if (!database || database.deletedAt) continue;
			const seen = new Set<string>();
			const upstreams: ReadEndpoint['upstreams'] = [];
			const push = (upstreamNodeId: string, port: number): void => {
				const key = `${upstreamNodeId}:${port}`;
				if (seen.has(key)) return;
				seen.add(key);
				const sameNode = upstreamNodeId === nodeId;
				upstreams.push({
					nodeId: upstreamNodeId,
					address: sameNode ? '127.0.0.1' : (nodesById.get(upstreamNodeId)?.privateAddress ?? null),
					port,
					// As for primary endpoints: a same-node upstream is the database's own loopback port, which
					// speaks its protocol, not node mTLS. `pinned` with no fingerprint passes it through.
					trust: sameNode ? 'pinned' : this.trustForProvider(upstreamNodeId),
					tlsFingerprint: sameNode ? null : (certs.get(upstreamNodeId) ?? null),
				});
			};
			if (database.engine === 'postgres') {
				const readable = (this.#replicasByDbId.get(database.id) ?? [])
					.filter(
						(replica) =>
							replica.removingAt === null &&
							replica.hostPort !== null &&
							replica.primaryGeneration === database.primaryGeneration &&
							databaseReplicaReadable(replica.status),
					)
					.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
				for (const replica of readable) push(replica.nodeId, replica.hostPort!);
			}
			// The primary is the fallback when every replica stops serving between reconciles.
			push(database.nodeId, database.hostPort);
			if (upstreams.length === 0) continue;
			endpoints.push({
				id: row.id,
				kind: 'database',
				serviceId: row.serviceId,
				role: 'read',
				localPort: row.localPort,
				upstreams: upstreams.slice(0, 8),
				...this.gatewayFor(row.serviceId),
				version: row.version,
			});
		}
		return endpoints.sort((a, b) => a.localPort - b.localPort);
	}

	/**
	 * The container networks this node must serve endpoints on (D522): those of every container it
	 * runs, managed databases included, so an organisation's network is usually ready before its first
	 * app is deployed. The agent reports back the ones it can serve.
	 */
	gatewayNetworksForNode(nodeId: string, workloads: readonly WorkloadDesired[]): { gatewayNetworks?: string[] } {
		if (!this.gatewayAt(nodeId) || !this.nodeCapable(nodeId, ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY)) return {};
		const networks = new Set<string>();
		for (const workload of workloads) {
			if (workload.runtime !== 'container' && workload.runtime !== 'compose') continue;
			// Model servers and Kubernetes machines have bridges of their own.
			if (workload.aiServer || workload.kubernetes) continue;
			networks.add(workloadNetworkName(workload));
		}
		return { gatewayNetworks: [...networks].sort().slice(0, GATEWAY_NETWORKS_MAX) };
	}

	private nodeCapable(nodeId: string, capability: string): boolean {
		const node = this.nodesById().get(nodeId);
		return node ? this.capabilitiesOf(node).includes(capability) : false;
	}

	/** Public CA material for one node; absent until the flag is on and the node is capable. */
	nodeTrustForNode(nodeId: string) {
		if (!this.gatewayAt(nodeId)) return undefined;
		return this.ctx.nodeCa.trustFor(nodeId) ?? undefined;
	}

	// ---------------------------------------------------------------- batch loaders

	private nodesById(): Map<string, NodeSummary> {
		if (!this.#nodesById) {
			const rows = this.ctx.db
				.select({
					id: nodes.id,
					privateAddress: nodes.privateAddress,
					capabilitiesJson: nodes.capabilitiesJson,
				})
				.from(nodes)
				.all();
			this.#nodesById = new Map(rows.map((row) => [row.id, row]));
		}
		return this.#nodesById;
	}

	private capabilitiesOf(node: NodeSummary): string[] {
		let cached = this.#capsByNodeId.get(node.id);
		if (!cached) {
			cached = nodeCapabilityList(node.capabilitiesJson);
			this.#capsByNodeId.set(node.id, cached);
		}
		return cached;
	}

	private certSerialByNodeId(): Map<string, string> {
		if (!this.#certSerialByNodeId) {
			const rows = this.ctx.db
				.select({ nodeId: nodeCertificates.nodeId, serial: nodeCertificates.serial })
				.from(nodeCertificates)
				.all();
			this.#certSerialByNodeId = new Map(rows.map((row) => [row.nodeId, row.serial]));
		}
		return this.#certSerialByNodeId;
	}

	private ensureEndpointsLoaded(): EndpointRow[] {
		if (!this.#endpoints) {
			const rows = this.ctx.db.select().from(serviceEndpoints).all();
			const byUpstream = new Map<string, EndpointRow[]>();
			const byConsumer = new Map<string, EndpointRow[]>();
			const dbConsumers = new Map<string, string[]>();
			for (const row of rows) {
				let up = byUpstream.get(row.upstreamNodeId);
				if (!up) {
					up = [];
					byUpstream.set(row.upstreamNodeId, up);
				}
				up.push(row);

				let cons = byConsumer.get(row.consumerNodeId);
				if (!cons) {
					cons = [];
					byConsumer.set(row.consumerNodeId, cons);
				}
				cons.push(row);

				if (row.serviceKind === 'database') {
					let list = dbConsumers.get(row.serviceId);
					if (!list) {
						list = [];
						dbConsumers.set(row.serviceId, list);
					}
					list.push(row.consumerNodeId);
				}
			}
			this.#endpoints = rows;
			this.#endpointsByUpstream = byUpstream;
			this.#endpointsByConsumer = byConsumer;
			this.#databaseConsumersByDbId = dbConsumers;
		}
		return this.#endpoints;
	}

	private endpointsByUpstream(): Map<string, EndpointRow[]> {
		this.ensureEndpointsLoaded();
		return this.#endpointsByUpstream!;
	}

	private endpointsByConsumer(): Map<string, EndpointRow[]> {
		this.ensureEndpointsLoaded();
		return this.#endpointsByConsumer!;
	}

	private databaseConsumersByDbId(): Map<string, string[]> {
		this.ensureEndpointsLoaded();
		return this.#databaseConsumersByDbId!;
	}

	private databasesById(): Map<string, DatabaseSummary> {
		if (!this.#databasesById) {
			const rows = this.ctx.db
				.select({
					id: databases.id,
					orgId: databases.orgId,
					engine: databases.engine,
					nodeId: databases.nodeId,
					hostPort: databases.hostPort,
					poolerPort: databases.poolerPort,
					primaryGeneration: databases.primaryGeneration,
					deletedAt: databases.deletedAt,
				})
				.from(databases)
				.all();
			this.#databasesById = new Map(rows.map((row) => [row.id, row]));
		}
		return this.#databasesById;
	}

	private storagePortById(): Map<string, number> {
		if (!this.#storagePortById) {
			const rows = this.ctx.db
				.select({ id: storageInstances.id, hostPort: storageInstances.hostPort })
				.from(storageInstances)
				.all();
			this.#storagePortById = new Map(rows.map((row) => [row.id, row.hostPort]));
		}
		return this.#storagePortById;
	}

	private aiServerPortById(): Map<string, number> {
		if (!this.#aiServerPortById) {
			const rows = this.ctx.db
				.select({ id: aiServers.id, hostPort: aiServers.hostPort })
				.from(aiServers)
				.all();
			this.#aiServerPortById = new Map(
				rows.filter((row): row is { id: string; hostPort: number } => typeof row.hostPort === 'number').map((row) => [row.id, row.hostPort]),
			);
		}
		return this.#aiServerPortById;
	}

	private ensureReplicasLoaded(): void {
		if (this.#replicasLoaded) return;
		const rows = this.ctx.db
			.select({
				id: databaseReplicas.id,
				databaseId: databaseReplicas.databaseId,
				nodeId: databaseReplicas.nodeId,
				hostPort: databaseReplicas.hostPort,
				status: databaseReplicas.status,
				primaryGeneration: databaseReplicas.primaryGeneration,
				removingAt: databaseReplicas.removingAt,
			})
			.from(databaseReplicas)
			.all();
		for (const row of rows) {
			this.#replicaById.set(row.id, row);
			let byDb = this.#replicasByDbId.get(row.databaseId);
			if (!byDb) {
				byDb = [];
				this.#replicasByDbId.set(row.databaseId, byDb);
			}
			byDb.push(row);
			if (row.removingAt === null) {
				let byNode = this.#activeReplicasByNodeId.get(row.nodeId);
				if (!byNode) {
					byNode = [];
					this.#activeReplicasByNodeId.set(row.nodeId, byNode);
				}
				byNode.push(row);
			}
		}
		this.#replicasLoaded = true;
	}

	private replicaConsumersByPrimaryNodeId(): Map<string, string[]> {
		if (!this.#replicaConsumersByPrimaryNodeId) {
			this.ensureReplicasLoaded();
			const dbs = this.databasesById();
			const map = new Map<string, string[]>();
			for (const replica of this.#replicaById.values()) {
				if (replica.removingAt !== null) continue;
				const db = dbs.get(replica.databaseId);
				if (!db || db.deletedAt !== null) continue;
				let list = map.get(db.nodeId);
				if (!list) {
					list = [];
					map.set(db.nodeId, list);
				}
				list.push(replica.nodeId);
			}
			this.#replicaConsumersByPrimaryNodeId = map;
		}
		return this.#replicaConsumersByPrimaryNodeId;
	}

	/** Replica nodes on other hosts that stream from this primary and thus use its listener. */
	private replicaClientIds(databaseId: string, providerNodeId: string): string[] {
		const db = this.databasesById().get(databaseId);
		if (!db || db.deletedAt !== null) return [];
		this.ensureReplicasLoaded();
		const replicas = this.#replicasByDbId.get(databaseId) ?? [];
		const out: string[] = [];
		for (const replica of replicas) {
			if (replica.removingAt !== null) continue;
			if (replica.nodeId !== providerNodeId && replica.primaryGeneration === db.primaryGeneration) {
				out.push(replica.nodeId);
			}
		}
		return out;
	}

	/**
	 * One provider listener has one client-auth mode. `install-ca` only when the provider and every
	 * remote consumer advertise `endpoints-gateway`; otherwise the listeners stay pinned (C2).
	 */
	private trustForProvider(providerNodeId: string): EndpointTrustMode {
		const cached = this.#trustByProvider.get(providerNodeId);
		if (cached !== undefined) return cached;
		const nodesById = this.nodesById();
		const provider = nodesById.get(providerNodeId);
		if (!provider) {
			this.#trustByProvider.set(providerNodeId, 'pinned');
			return 'pinned';
		}
		const consumers = (this.endpointsByUpstream().get(providerNodeId) ?? [])
			.map((row) => row.consumerNodeId)
			.filter((nodeId) => nodeId !== providerNodeId);
		const replicaConsumers = this.replicaConsumersByPrimaryNodeId().get(providerNodeId) ?? [];
		const consumerNodes: NodeSummary[] = [];
		for (const nodeId of new Set([...consumers, ...replicaConsumers])) {
			const consumer = nodesById.get(nodeId);
			if (consumer) consumerNodes.push(consumer);
		}
		const trust = endpointTrustMode(
			{ capabilities: this.capabilitiesOf(provider) },
			consumerNodes.map((node) => ({ capabilities: this.capabilitiesOf(node) })),
		);
		this.#trustByProvider.set(providerNodeId, trust);
		return trust;
	}
}
