import type { DesiredState, ServiceProvider } from '@yoal/contracts';
import { EndpointState } from './endpoints.ts';
import { featureEnabled } from '../config.ts';
import { DesiredStatePart, type DesiredStateContext } from './context.ts';

type DatabaseFields =
	| 'databasePurges'
	| 'databaseBackupTasks'
	| 'databasePitrTasks'
	| 'databaseRotations'
	| 'databaseCredentialTasks'
	| 'databaseStudioPrincipals'
	| 'databasePoolerRestarts'
	| 'databaseReplication'
	| 'databaseReplicaLinks'
	| 'databaseReplicaPromotions';

/** W10 fields, omitted entirely while SYNC_REPLICA is off so the golden desired state is unchanged. */
type DurabilityFields = 'databaseMembers' | 'databaseSyncTasks' | 'databaseSwitchovers';

/** Databases: purges, backups, PITR, rotations, credentials, pooler restarts and replication (C7). */
export class DatabaseState extends DesiredStatePart {
	private readonly endpoints: EndpointState;

	constructor(state: DesiredStateContext, endpoints?: EndpointState) {
		super(state);
		this.endpoints = endpoints ?? new EndpointState(state.ctx, state.allNodes);
	}
	async tasks(): Promise<
		Pick<DesiredState, DatabaseFields | DurabilityFields> & Pick<Partial<DesiredState>, 'databaseReplicaRewinds'>
	> {
		const { node } = this.state;
		const rewinds = this.ctx.databaseReplicas.rewindsForNode(node.id);
		const base: Pick<DesiredState, DatabaseFields> = {
			// Trashed databases plus the old copy a finished (or rolled-back) move left here.
			databasePurges: [
				...new Set([
					...this.ctx.databases.purgesForNode(node.id),
					...this.ctx.moves.purgesForNode(node.id),
					// Removed replicas, promotion leftovers and fenced old primaries (C7).
					...this.ctx.databaseReplicas.purgesForNode(node.id),
				]),
			].sort(),
			databaseBackupTasks: await this.ctx.databases.backupTasksForNode(node.id),
			databasePitrTasks: await this.ctx.databases.pitrTasksForNode(node.id),
			databaseRotations: this.ctx.databases.rotationTasksForNode(node.id),
			databaseCredentialTasks: this.ctx.databases.credentialTasksForNode(node.id),
			databaseStudioPrincipals: this.ctx.databaseStudio.principals.tasksForNode(node.id),
			databasePoolerRestarts: this.ctx.databases.poolerRestartTasksForNode(node.id),
			databaseReplication: this.ctx.databaseReplicas.replicationTasksForNode(node.id),
			databaseReplicaLinks: this.replicaLinks(node.id),
			databaseReplicaPromotions: await this.ctx.databaseReplicas.promotionsForNode(node.id),
		};
		// Lane C's rewinds are omitted while empty, so the flag-off desired state (and the golden
		// fixtures) stay byte-identical.
		const withRewinds = rewinds.length > 0 ? { databaseReplicaRewinds: rewinds } : {};
		// W10 (SYNC_REPLICA): the keys are absent, not empty, with the flag off. That keeps every
		// existing desired state byte-identical (the golden test) and an older agent unaffected.
		// The exception is a resume task: it is a recovery path and must reach the node even after
		// the flag is turned off, so it is included only when one exists.
		const switchovers = this.ctx.databaseMembers.switchoverTasksForNode(node.id);
		if (!featureEnabled(this.ctx.config, 'SYNC_REPLICA')) {
			return {
				...base,
				...withRewinds,
				...(switchovers.length > 0 ? { databaseSwitchovers: switchovers } : {}),
			} as Pick<DesiredState, DatabaseFields | DurabilityFields> & Pick<Partial<DesiredState>, 'databaseReplicaRewinds'>;
		}
		return {
			...base,
			...withRewinds,
			// HA-PLAN H26: rendered per node, so a node outside a database's primary region never
			// carries its W11 policy (identical to before while every node is in one region).
			databaseMembers: this.ctx.databaseMembers.membersDesiredAll(500, node.id),
			databaseSyncTasks: this.ctx.databaseMembers.syncTasksForNode(node.id),
			databaseSwitchovers: switchovers,
		};
	}

	/**
	 * Replica links, each told how the primary's listener on its port checks clients. That listener
	 * is merged with the C2/H24 endpoint providers by port, so it is read from the merged plan: a
	 * pin against an install-CA listener is refused on both ends (C7, H24).
	 */
	private replicaLinks(nodeId: string): DesiredState['databaseReplicaLinks'] {
		const providers = new Map<string, Map<number, ServiceProvider>>();
		const providerOn = (primaryNodeId: string, port: number) => {
			let byPort = providers.get(primaryNodeId);
			if (!byPort) {
				byPort = new Map(this.endpoints.serviceProvidersForNode(primaryNodeId).map((provider) => [provider.listenPort, provider]));
				providers.set(primaryNodeId, byPort);
			}
			return byPort.get(port);
		};
		return this.ctx.databaseReplicas.linksForNode(nodeId).map((link) => {
			if (link.upstream.kind !== 'remote') return link;
			const trust = providerOn(link.upstream.nodeId, link.upstream.port)?.clientAuth;
			return trust === 'install-ca' ? { ...link, upstream: { ...link.upstream, trust } } : link;
		});
	}
}
