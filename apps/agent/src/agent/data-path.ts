/**
 * The data path: `yoal-dataplane.service` hand-over (HA-PLANES H30) and public database listeners
 * (D241). Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import { promises as fs } from 'node:fs';
import { MEMBER_RPC_DEFAULT_PORT, type DesiredState, type PublicDatabaseListener } from '@yoal/contracts';
import type { DataplaneConsumerDiscoveryEntry } from '../dataplane.ts';
import type { PublicDbCertificate } from '../public-db.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, log } from './util.ts';

export const dataPathMethods = {
	/**
	 * Hand forwarders, replica links and public-DB listeners to `yoal-dataplane.service` (H30).
	 * Closes embedded listeners before first activation so there are zero port conflicts.
	 */
	async syncDataplane(this: AgentRuntime, state: DesiredState): Promise<void> {
		try {
			const listeners = state.publicDatabases ?? [];
			const firewallReady = await this.preparePublicDatabasePrerequisites(listeners);
			if (!this.dataplaneActive) {
				this.serviceForwarder.close();
				this.publicDb.close();
				await this.replicaLinks.close();
			}
			const trustMaterial = this.nodeCa.material(state.nodeTrust);
			const nodeCert = this.nodeCertificate.ensure();
			const rpcPort = state.agentPlane?.memberRpcPort ?? MEMBER_RPC_DEFAULT_PORT;
			const consumerDiscovery: DataplaneConsumerDiscoveryEntry[] = [];
			if (state.agentPlane?.consumerDiscovery && state.databaseMembers?.length) {
				const byDb = new Map(state.databaseMembers.map((m) => [m.databaseId, m]));
				for (const ep of state.serviceEndpoints) {
					if (ep.kind !== 'database' || (ep.role && ep.role !== 'primary')) continue;
					const desiredDb = byDb.get(ep.serviceId);
					if (!desiredDb || desiredDb.members.length < 2) continue;
					const members = desiredDb.members
						.filter((m): m is typeof m & { address: string; providerPort: number } =>
							Boolean(m.address) && typeof m.providerPort === 'number' && m.providerPort > 0,
						)
						.map((m) => ({
							nodeId: m.nodeId,
							address: m.address,
							providerPort: m.providerPort,
							fingerprint: null,
						}));
					if (members.length >= 2) {
						consumerDiscovery.push({
							databaseId: ep.serviceId,
							localPort: ep.localPort,
							...(ep.gatewayAddress ? { gatewayAddress: ep.gatewayAddress } : {}),
							memberRpcPort: rpcPort,
							minGeneration: desiredDb.generation,
							members,
						});
					}
				}
			}
			const status = await this.dataplaneSync.apply({
				version: 1,
				desiredStateVersion: state.version,
				nodeId: this.config.nodeId,
				dataDir: this.config.dataDir,
				serviceEndpoints: state.serviceEndpoints,
				readEndpoints: state.readEndpoints ?? [],
				serviceProviders: state.serviceProviders,
				gatewayAllowed: this.endpointGuardReady,
				gateways: this.gatewayNetworks.addresses(),
				trust: trustMaterial
					? {
							keyPem: trustMaterial.keyPem,
							certPem: trustMaterial.certPem,
							caBundlePem: trustMaterial.caBundlePem,
							revokedSerials: [...trustMaterial.revokedSerials],
							generation: trustMaterial.generation,
						}
					: null,
				nodeCertificate: nodeCert ? { certPem: nodeCert.certPem, keyPem: nodeCert.keyPem } : null,
				databaseReplicaLinks: state.databaseReplicaLinks ?? [],
				publicDatabases: {
					listeners,
					firewallReady,
					helperOutdated: this.publicDbHelperOutdated,
					certificates: [...this.publicDbCertificates.entries()],
				},
				...(consumerDiscovery.length > 0 ? { consumerDiscovery } : {}),
			});
			if (status) {
				this.dataplaneActive = true;
			} else {
				// Helper did not have the dataplane verb or unit failed to start: fall back to embedded
				// forwarders so workloads are never left without DB connectivity.
				this.dataplaneActive = false;
				log('warn', 'yoal-dataplane did not come up; falling back to embedded forwarders');
				this.serviceForwarder.converge(state.serviceEndpoints, state.serviceProviders, {
					...(state.readEndpoints ? { readEndpoints: state.readEndpoints } : {}),
					trust: trustMaterial,
					gatewayAllowed: this.endpointGuardReady,
					gateways: this.gatewayNetworks.addresses(),
				});
				this.publicDb.converge(listeners, {
					firewallReady,
					helperOutdated: this.publicDbHelperOutdated,
					certificates: this.publicDbCertificates,
				});
				await this.replicaLinks.converge(state.databaseReplicaLinks ?? [], { trust: trustMaterial });
			}
		} catch (error) {
			log('error', `Dataplane sync failed: ${errorText(error)}`);
		}
	},

	/** Apply per-port firewall rules & copy TLS certs for public DB listeners; returns whether firewall is ready. */
	async preparePublicDatabasePrerequisites(this: AgentRuntime, listeners: PublicDatabaseListener[]): Promise<boolean> {
		if (listeners.length === 0 && !this.publicDbReported) {
			if (this.publicDbCertificates.size > 0) this.publicDbCertificates.clear();
			this.publicDbCertNames = '';
			return this.publicDbFirewallKey === '[]';
		}
		if (listeners.length > 0) this.publicDbReported = true;
		let memo = this.publicDbMemo;
		if (!memo || memo.listeners !== listeners) {
			const rules = listeners.map((listener) => ({ port: listener.port, allow: [...listener.allow].sort() })).sort((a, b) => a.port - b.port);
			const key = JSON.stringify(rules);
			const names = [...new Set(listeners.flatMap((listener) => listener.certificateNames))].sort();
			memo = { listeners, rules, key, names, namesKey: names.join(',') };
			this.publicDbMemo = memo;
		}
		const { rules, key, names, namesKey } = memo;
		// A node that never served a listener leaves the helper alone (and older helpers quiet).
		if (key !== this.publicDbFirewallKey && (listeners.length > 0 || this.publicDbReported)) {
			try {
				const applied = await this.helper.publicDbFirewall(rules);
				this.publicDbHelperOutdated = applied === null;
				this.publicDbFirewallKey = applied === null ? null : key;
			} catch (error) {
				this.publicDbFirewallKey = null;
				log('warn', `Public database firewall not applied, listeners stay closed: ${errorText(error)}`);
			}
		}
		const missing = listeners.some((listener) => !listener.certificateNames.some((name) => this.publicDbCertificates.has(name)));
		const age = Date.now() - this.publicDbCertsAt;
		if (names.length === 0) {
			if (this.publicDbCertificates.size > 0) this.publicDbCertificates.clear();
			this.publicDbCertNames = '';
		} else if (!this.publicDbHelperOutdated && (namesKey !== this.publicDbCertNames || age > 10 * 60_000 || (missing && age > 60_000))) {
			this.publicDbCertsAt = Date.now();
			this.publicDbCertNames = namesKey;
			try {
				const results = (await this.helper.publicDbTls(names)) ?? [];
				const next = new Map<string, PublicDbCertificate>();
				for (const result of results) {
					if (!result.found || !result.certPath || !result.keyPath) continue;
					const [certPem, keyPem] = await Promise.all([fs.readFile(result.certPath, 'utf8'), fs.readFile(result.keyPath, 'utf8')]);
					next.set(result.name, { certPem, keyPem });
				}
				this.publicDbCertificates = next;
			} catch (error) {
				log('warn', `Copying public database certificates failed: ${errorText(error)}`);
			}
		}
		return this.publicDbFirewallKey === key;
	},

	/**
	 * Public database access (docs/DATABASES.md §19.4, D241): apply the helper's per-port firewall
	 * when the rule set changed (listeners bind only while it is current), keep the `*.db`
	 * certificates copied out of Caddy's storage, then converge the proxy. Never throws.
	 */
	async syncPublicDatabases(this: AgentRuntime, listeners: PublicDatabaseListener[]): Promise<void> {
		try {
			const firewallReady = await this.preparePublicDatabasePrerequisites(listeners);
			if (this.dataplaneActive) return;
			this.publicDb.converge(listeners, {
				firewallReady,
				helperOutdated: this.publicDbHelperOutdated,
				certificates: this.publicDbCertificates,
			});
		} catch (error) {
			log('error', `Public database converge failed: ${errorText(error)}`);
		}
	},
};

export type DataPathMethods = typeof dataPathMethods;
