import type { RequestHandler } from './$types';
import {
	agentEventAckSchema,
	agentJobHeartbeatSchema,
	agentJobResultSchema,
	agentNodeTaskResultSchema,
	certificateUploadSchema,
	heartbeatSchema,
	mailEventsBatchSchema,
	mailInboundDeliverSchema,
	mailOutboxAckSchema,
	nodeJoinSchema,
	CONTAINER_CONSOLE_TOKEN_HEADER,
	STUDIO_TOKEN_HEADER,
	telemetryBatchSchema
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { identityGeneration } from '@yoal/core';
import { json, readJson, route } from '#lib/server/api.js';

function nodeToken(request: Request): string {
	const header = request.headers.get('authorization') ?? '';
	if (!header.startsWith('Bearer ')) throw new Response('Unauthorized', { status: 401 });
	return header.slice(7).trim();
}

/**
 * Agent protocol (DESIGN §3.3, §8). Machine-authenticated with a node bearer token; no cookies,
 * no CSRF. `desired-state` long-polls so a deploy converges in ~1 s without polling cost.
 */
const handler: RequestHandler = async (event) => {
	const { request, url } = event;
	const action = event.params.path?.replace(/^\//, '') ?? '';
	const method = request.method;

	return route(async () => {
		if (action === 'join') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, nodeJoinSchema);
			const result = core.nodes.join(input);
			return json(result, 201);
		}

		const token = nodeToken(request);

		if (action === 'desired-state') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			// Authenticate before holding the long-poll: an unknown or rotated token gets a 401
			// immediately instead of a 304 after the wait.
			core.nodes.authenticate(token);
			const current = core.nodes.stateVersion();
			const etag = `"v${current}"`;
			const clientVersion = Number(
				request.headers.get('if-none-match')?.replace(/[^0-9]/g, '') ?? 0
			);
			const wait = Math.min(Number(url.searchParams.get('wait') ?? 0), 25);
			if (clientVersion === current && wait > 0) {
				await core.nodes.waitForStateChange(current, wait * 1000, request.signal);
			}
			if (clientVersion === core.nodes.stateVersion())
				return new Response(null, {
					status: 304,
					headers: { etag: `"v${core.nodes.stateVersion()}"`, 'cache-control': 'no-store' }
				});
			const state = await core.nodes.desiredState(token);
			return json(state, 200, { etag: `"v${state.version}"`, 'cache-control': 'no-store' });
		}

		if (action === 'heartbeat') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, heartbeatSchema);
			// The agent's send time, for the `clocks` HA check; an older agent omits it.
			const agentTime = Number(request.headers.get('x-yoal-agent-time') ?? '');
			return core.nodes.heartbeat(token, input, Number.isFinite(agentTime) && agentTime > 0 ? agentTime : undefined);
		}

		// A node in an offline drill asks only this while dark (D235). Not a heartbeat: answering it
		// must not mark the node online, or the drill would test nothing.
		if (action === 'drill') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			return json(core.nodeDrills.poll(token), 200, { 'cache-control': 'no-store' });
		}

		if (action === 'storage') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			return core.nodes.storageFor(token);
		}

		const activation = /^workloads\/([^/]+)\/activation$/.exec(action);
		if (activation) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.workloads.activationFor(node.id, activation[1]!);
		}

		// The shared secrets an ingress needs (HA-PLAN H20, G8): node authenticated, never in desired
		// state, and refused for a node outside the set. The agent caches them 0600 under its data dir.
		if (action === 'ingress/activation') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.ingressSet.activation(node.id), 200, { 'cache-control': 'no-store' });
		}

		// Scoped arbiter credentials for data nodes (HA-PLANES H31, W11): node authenticated, never
		// in desired state. Cached 0600 on disk so DB self-fencing/promotion works without control plane.
		if (action === 'ha/arbiter') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.databaseMembers.arbiterActivation(node.id), 200, { 'cache-control': 'no-store' });
		}

		// Shared certificates (HA-PLAN H20, W7). An ingress fetches the pairs it serves; the holder
		// uploads the pair its issuer produced. Both are node-authenticated, and the private key
		// travels only here — never in desired state, logs or an audit argument. With the flag off
		// the activation is empty, so the agent keeps today's per-node issuance.
		if (action === 'certificates/activation') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.certificates.distribute(node.id), 200, { 'cache-control': 'no-store' });
		}

		if (action === 'certificates/upload') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, certificateUploadSchema);
			const node = core.nodes.authenticate(token);
			return core.certificates.ingest(node.id, input);
		}

		// Kubernetes manifests (docs/KUBERNETES.md K9, K12, K19): RBAC, access-key bindings and
		// attachment Secrets for a server machine on this node. Fetched like an activation, never
		// put in desired state, because attachment Secrets carry passwords.
		const k8sManifests = /^kubernetes\/manifests\/([^/]+)$/.exec(action);
		if (k8sManifests) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.kubernetes.manifests(node.id, k8sManifests[1]!), 200, { 'cache-control': 'no-store' });
		}

		// Workload identity (IAM.md I18): the node's agent mints a token for one of its workloads,
		// either for the file it delivers (aud=yoal) or for the metadata endpoint's other audiences.
		const identity = /^workloads\/([^/]+)\/identity$/.exec(action);
		if (identity) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			const audience = url.searchParams.get('audience')?.trim() || 'yoal';
			return json(await core.workloads.identityFor(node.id, identity[1]!, audience), 200, {
				'cache-control': 'no-store',
			});
		}

		// Event notifications (D122): the broker's node publishes pending deliveries and acks them.
		if (action === 'events/lease') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.events.lease(node.id);
		}

		if (action === 'events/ack') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, agentEventAckSchema);
			const node = core.nodes.authenticate(token);
			return core.events.ack(node.id, input);
		}

		// Node tasks (D124): queue and function tools the target node runs once and reports.
		if (action === 'tasks/lease') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), 25);
			if (wait > 0) await core.nodeTasks.waitForPending(node.id, wait * 1000, request.signal);
			return json(core.nodeTasks.lease(node.id), 200, { 'cache-control': 'no-store' });
		}

		if (action === 'tasks/result') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, agentNodeTaskResultSchema);
			const node = core.nodes.authenticate(token);
			return core.nodeTasks.complete(node.id, input);
		}

		// Jobs (plan 09): the project's node leases runs, reports the ones it holds and posts exits.
		if (action === 'jobs/lease') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), 25);
			if (wait > 0) await core.jobs.waitForQueued(node.id, wait * 1000, request.signal);
			return json(core.jobs.lease(node.id), 200, { 'cache-control': 'no-store' });
		}

		if (action === 'jobs/heartbeat') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, agentJobHeartbeatSchema);
			const node = core.nodes.authenticate(token);
			return core.jobs.heartbeat(node.id, input);
		}

		if (action === 'jobs/result') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, agentJobResultSchema);
			const node = core.nodes.authenticate(token);
			return core.jobs.complete(node.id, input);
		}

		// Release commands (HA-PLAN H25): the leased node fetches the new release's environment and
		// secrets for one run, as a copy of that release would get them. Never in desired state.
		const releaseCommand = /^release-commands\/([^/]+)$/.exec(action);
		if (releaseCommand) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.releaseCommands.activation(node.id, releaseCommand[1]!), 200, { 'cache-control': 'no-store' });
		}

		// Email (docs/EMAIL.md §3.5, D117): only the mail node's agent may call these. The state
		// carries opened DKIM keys, so like an activation it is fetched, never put in desired state.
		if (action === 'email/state') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.email.stateForNode(node.id), 200, { 'cache-control': 'no-store' });
		}

		if (action === 'email/outbox') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			const limit = Number(url.searchParams.get('limit') ?? 50);
			const wait = Math.min(Math.max(Number(url.searchParams.get('wait') ?? 0) || 0, 0), 25);
			const messages = await core.email.waitAndClaimOutbox(node.id, limit, wait * 1000, request.signal);
			return json({ messages }, 200, { 'cache-control': 'no-store' });
		}

		if (action === 'email/outbox/ack') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, mailOutboxAckSchema);
			const node = core.nodes.authenticate(token);
			return { acked: core.email.ackOutbox(node.id, input.messageIds) };
		}

		// One received message (docs/EMAIL.md §6.3), with its body when the address keeps mail.
		if (action === 'email/inbound') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			const input = await readJson(request, mailInboundDeliverSchema);
			return core.email.inbound.receive(node.id, input);
		}

		if (action === 'email/events') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const input = await readJson(request, mailEventsBatchSchema);
			const node = core.nodes.authenticate(token);
			return core.email.ingestEvents(node.id, input.events);
		}

		const rotation = /^database-rotations\/([^/]+)$/.exec(action);
		if (rotation) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.databases.rotationActivation(node.id, rotation[1]!);
		}

		// The primary's `yoal_repl` password for one replication task (C7); never in desired state.
		const replication = /^database-replication\/([^/]+)$/.exec(action);
		if (replication) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.databaseReplicas.replicationActivation(node.id, replication[1]!);
		}

		const pitrTask = /^database-pitr\/([^/]+)$/.exec(action);
		if (pitrTask) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.databases.pitrActivation(node.id, pitrTask[1]!);
		}

		// The `yoal_repl` password and slot for one pg_rewind (W10); never in desired state.
		const rewind = /^database-rewind\/([^/]+)$/.exec(action);
		if (rewind) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.databaseReplicas.rewindActivation(node.id, rewind[1]!);
		}

		// SMB credentials for one share mount (docs/STORAGE.md §3, D143); never in desired state.
		const shareCredential = /^share-mounts\/([^/]+)\/credentials$/.exec(action);
		if (shareCredential) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.shares.credentialsFor(node.id, shareCredential[1]!), 200, { 'cache-control': 'no-store' });
		}

		// The dashboard's agent.env settings for this node (node-settings.ts); desired state has only the digest.
		if (action === 'node-env') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.nodeEnv.payload(node.id), 200, { 'cache-control': 'no-store' });
		}

		// Disk pool cluster tokens (D268); never in desired state.
		if (action === 'pool-state') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return json(core.pools.agentState(node.id));
		}

		const credential = /^database-credentials\/([^/]+)$/.exec(action);
		if (credential) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.databases.credentialActivation(node.id, credential[1]!);
		}

		// The read-only studio principal's password (plan 22 track G); never in desired state.
		const studioPrincipal = /^database-studio-principal\/([^/]+)$/.exec(action);
		if (studioPrincipal) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			return core.databaseStudio.principals.activation(node.id, studioPrincipal[1]!);
		}

		const studioSession = /^database-studio\/([^/]+)$/.exec(action);
		if (studioSession) {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			// The node bearer says which node is asking; the session token proves this request came
			// through a browser session the control plane minted (plan 22).
			const studioToken = request.headers.get(STUDIO_TOKEN_HEADER)?.trim();
			if (!studioToken) return json({ error: 'unauthorized' }, 401);
			const node = core.nodes.authenticate(token);
			return core.databaseStudio.activation(node.id, studioSession[1]!, studioToken);
		}

		// Container console (D127): the node bearer says which node is asking; the console token
		// proves the call came through a dashboard request the control plane authorised.
		if (action === 'container-console') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const consoleToken = request.headers.get(CONTAINER_CONSOLE_TOKEN_HEADER)?.trim();
			if (!consoleToken) return json({ error: 'unauthorized' }, 401);
			const node = core.nodes.authenticate(token);
			return core.containerConsole.activation(node.id, consoleToken);
		}

		// Confidential OIDC clients and social providers for the identity process (docs/IAM.md
		// §11.2). Like `email/state`, the secret is opened at the control plane — the sealed rows use
		// the control plane's org keys, which the separate process does not have — and fetched over
		// the node-token channel, never placed in desired state. The agent relays it to the process
		// over the private unix socket, which seals it again with its own master key before storing.
		if (action === 'identity/secrets') {
			if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
			const node = core.nodes.authenticate(token);
			// Only the identity projection is needed, not the node's whole desired state (O008).
			const identity = core.nodes.identityFor(token);
			if (!identity) return json({ generation: 0, pools: [] }, 200, { 'cache-control': 'no-store' });
			const wanted = new Set(identity.pools.map((pool) => pool.id));
			const clients = core.ctx.sqlite
				.query<
					{ id: string; pool_id: string; client_id: string; client_secret_sealed: string | null; org_id: string },
					[]
				>(
					`SELECT c.id, c.pool_id, c.client_id, c.client_secret_sealed, p.org_id
					   FROM user_pool_clients c JOIN user_pools p ON p.id = c.pool_id
					  WHERE p.disabled_at IS NULL AND p.engine = 'yoal-identity'
					  ORDER BY c.name COLLATE NOCASE`,
				)
				.all()
				.filter((client) => wanted.has(client.pool_id));
			const providers = core.ctx.sqlite
				.query<
					{
						pool_id: string;
						provider: string;
						client_id: string;
						client_secret_sealed: string;
						scopes_json: string;
						enabled: number;
						org_id: string;
					},
					[]
				>(
					`SELECT o.pool_id, o.provider, o.client_id, o.client_secret_sealed, o.scopes_json, o.enabled, p.org_id
					   FROM user_pool_oauth_providers o JOIN user_pools p ON p.id = o.pool_id
					  WHERE p.disabled_at IS NULL AND p.engine = 'yoal-identity'`,
				)
				.all()
				.filter((provider) => wanted.has(provider.pool_id));
			const pools = identity.pools.map((pool) => ({
				id: pool.id,
				orgId: pool.orgId,
				clients: clients
					.filter((client) => client.pool_id === pool.id)
					.map((client) => {
						let secret: string | null = null;
						if (client.client_secret_sealed) {
							try {
								secret = core.ctx.secrets.open(client.org_id, client.client_secret_sealed);
							} catch {
								secret = null; // A damaged sealed row fails that client closed.
							}
						}
						return { id: client.id, clientId: client.client_id, secret };
					}),
				oauthProviders: providers
					.filter((provider) => provider.pool_id === pool.id)
					.flatMap((provider) => {
						try {
							return [
								{
									provider: provider.provider,
									clientId: provider.client_id,
									secret: core.ctx.secrets.open(provider.org_id, provider.client_secret_sealed),
									scopes: JSON.parse(provider.scopes_json) as string[],
									enabled: provider.enabled === 1,
								},
							];
						} catch {
							return [];
						}
					}),
			}));
			const generation = identityGeneration({
				nodeId: node.id,
				pools: pools.map((pool) => ({
					id: pool.id,
					clients: pool.clients.map((client) => [client.id, client.clientId, client.secret !== null]),
					providers: pool.oauthProviders.map((provider) => [provider.provider, provider.clientId, provider.scopes, provider.enabled]),
				})),
			});
			return json({ generation, pools }, 200, { 'cache-control': 'no-store' });
		}

		if (action === 'telemetry') {
			if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
			const batch = await readJson(request, telemetryBatchSchema);
			// The token authenticates the node; the payload must not claim another one.
			const node = core.nodes.authenticate(token);
			if (node.id !== batch.nodeId) return json({ error: 'node_mismatch' }, 403);
			// Database, object-storage and broker sizes and snapshots land in SQLite even when
			// ClickHouse is disabled (D57, S7, D123).
			const databases = await core.databases.ingestTelemetry(
				node.id,
				batch.databases,
				batch.databaseSnapshots
			);
			const storage = await core.storage.ingestTelemetry(
				node.id,
				batch.objectStorage,
				batch.objectStorageBuckets
			);
			const brokerStats = await core.brokers.ingestTelemetry(
				node.id,
				batch.brokers,
				batch.brokerQueues
			);
			// The spool is disk state on the node; record its gaps even without ClickHouse so the
			// traffic chart and the HA page can show what an outage cost (HA-PLAN H28/W12).
			if (batch.spool) {
				try {
					core.telemetrySpool.record(node.id, batch.spool);
				} catch {
					// Observability metadata must never fail the node's telemetry POST.
				}
			}
			if (!core.ctx.telemetry || !(await core.ctx.telemetry.ready()))
				return json({
					ok: true,
					stored: 0,
					databasesStored: 0,
					storageStored: 0,
					brokersStored: 0,
					detail: 'telemetry disabled'
				});
			const result =
				batch.buckets.length > 0 ? await core.ctx.telemetry.ingest(batch.buckets) : { inserted: 0 };
			// Analytics Engine datapoints from function bindings (docs/FUNCTIONS.md §4.5). The store's
			// ingest is fail-open, so a ClickHouse hiccup cannot fail the node's telemetry path.
			if (batch.analytics.length > 0) await core.ctx.telemetry.ingestAnalytics(batch.analytics);
			// Tail-worker items (phase 3) take the same fail-open route.
			if (batch.tails.length > 0) await core.ctx.telemetry.ingestTails(batch.tails);
			return {
				ok: true,
				stored: result.inserted,
				databasesStored: databases.stored,
				storageStored: storage.stored,
				brokersStored: brokerStats.stored,
				analyticsStored: batch.analytics.length,
				tailsStored: batch.tails.length
			};
		}

		return json({ error: 'not_found', action }, 404);
	});
};

export const GET = handler;
export const POST = handler;
