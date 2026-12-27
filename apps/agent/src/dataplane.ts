/**
 * `yoal-agent dataplane` — isolated node-local data-path process (docs/HA-PLANES.md H30, H31).
 *
 * Owns the live `ServiceForwarder` (loopback + container gateway DB/storage endpoints, provider
 * overlay TLS listeners, and autonomous member primary discovery), `ReplicaLinkForwarder` (Postgres
 * WAL links), and `PublicDatabaseProxy` listeners.
 *
 * Driven purely by an atomic state snapshot (`/var/lib/yoal/agent/dataplane-state.json`) written by
 * `yoal-agent` and reloaded over `/run/yoal/dataplane.sock` (`POST /reload`). Has zero dependency
 * on the control plane or the root helper, so `yoal-agent` crashes, restarts and upgrades never
 * drop active DB connections or replication streams (I18).
 */
import { existsSync, promises as fs, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
	DatabaseReplicaLink,
	PublicDatabaseListener,
	ReadEndpoint,
	ServiceEndpoint,
	ServiceProvider,
} from '@yoal/contracts';
import { BUILD_VERSION } from './build-version.ts';
import { ServiceForwarder, type NodeTrustMaterial } from './endpoints.ts';
import { PublicDatabaseProxy, type PublicDbCertificate } from './public-db.ts';
import { ReplicaLinkForwarder } from './replica-links.ts';
import { notifyReady, notifyStopping, startWatchdog } from './sd-notify.ts';

export const DEFAULT_DATAPLANE_STATE = '/var/lib/yoal/agent/dataplane-state.json';
export const DEFAULT_DATAPLANE_SOCKET = '/run/yoal/dataplane.sock';

export interface DataplaneConsumerDiscoveryEntry {
	databaseId: string;
	localPort: number;
	gatewayAddress?: string;
	memberRpcPort: number;
	/**
	 * The primary generation the control plane last published. A member answering `primary` at a
	 * lower generation is an old primary that has not yet stopped (it rebooted, or its agent still
	 * remembers the role), never a target: discovery only follows promotions past this one.
	 */
	minGeneration?: number;
	members: Array<{
		nodeId: string;
		address: string;
		providerPort: number;
		fingerprint: string | null;
	}>;
}

/**
 * Atomic snapshot written by `yoal-agent` and loaded by `yoal-dataplane` on boot and on every
 * `POST /reload`. Contains everything needed to bind listeners without contacting the control plane.
 */
export interface DataplaneState {
	version: number;
	desiredStateVersion: number;
	digest: string;
	writtenAt: string;
	nodeId: string;
	dataDir: string;
	serviceEndpoints: ServiceEndpoint[];
	readEndpoints: ReadEndpoint[];
	serviceProviders: ServiceProvider[];
	gatewayAllowed: boolean;
	/** Verified container network gateways (D522); absent in a snapshot from an older agent. */
	gateways?: string[];
	trust: {
		keyPem: string;
		certPem: string;
		caBundlePem: string;
		revokedSerials: string[];
		generation: number;
	} | null;
	nodeCertificate: { certPem: string; keyPem: string } | null;
	databaseReplicaLinks: DatabaseReplicaLink[];
	publicDatabases: {
		listeners: PublicDatabaseListener[];
		firewallReady: boolean;
		helperOutdated: boolean;
		certificates: Array<[string, PublicDbCertificate]>;
	};
	/** Autonomous DB consumer discovery definitions (HA-PLANES H31). */
	consumerDiscovery?: DataplaneConsumerDiscoveryEntry[];
}

export interface DataplaneStatus {
	ok: true;
	version: string;
	pid: number;
	appliedStateVersion: number | null;
	digest: string | null;
	reloadedAt: string | null;
	watchdogEnabled: boolean;
	endpointsActive: number;
	providersActive: number;
	replicaLinksActive: number;
	publicDbListenersActive: number;
	discoveredPrimaries: Array<{
		databaseId: string;
		primaryNodeId: string | null;
		generation: number;
	}>;
}

function log(level: 'info' | 'warn' | 'error', message: string): void {
	const line = `${new Date().toISOString()} [yoal-dataplane] ${level} ${message}`;
	if (level === 'error') console.error(line);
	else console.log(line);
}

function toTrustMaterial(raw: DataplaneState['trust']): NodeTrustMaterial | null {
	if (!raw) return null;
	return {
		keyPem: raw.keyPem,
		certPem: raw.certPem,
		caBundlePem: raw.caBundlePem,
		revokedSerials: new Set(raw.revokedSerials),
		generation: raw.generation,
	};
}

export interface DataplaneRuntimeOptions {
	statePath: string;
	socketPath: string;
	dataDir: string;
	pollDiscovery?: (
		entries: DataplaneConsumerDiscoveryEntry[],
		trust: NodeTrustMaterial | null,
	) => Promise<Array<{ databaseId: string; primaryNodeId: string | null; generation: number; upstream?: { nodeId: string; address: string; port: number; fingerprint: string | null } }>>;
}

export class DataplaneRuntime {
	private forwarder: ServiceForwarder | null = null;
	private replicaLinks: ReplicaLinkForwarder | null = null;
	private readonly publicDb = new PublicDatabaseProxy({ log: (level, msg) => log(level, msg) });
	private server: ReturnType<typeof Bun.serve> | null = null;
	private state: DataplaneState | null = null;
	private reloadedAt: string | null = null;
	private watchdog = { enabled: false, stop: () => undefined as void };
	private discoveryTimer: ReturnType<typeof setInterval> | null = null;
	private discovered = new Map<string, { primaryNodeId: string | null; generation: number }>();
	private certKeyFingerprint = '';
	private stopping = false;

	constructor(private readonly options: DataplaneRuntimeOptions) {}

	async start(): Promise<void> {
		await this.loadFromDisk();
		await this.startControlSocket();
		this.startDiscoveryLoop();
		this.watchdog = startWatchdog();
		notifyReady(`serving v${this.state?.desiredStateVersion ?? 0}`);
		log('info', `Started pid=${process.pid} socket=${this.options.socketPath} state=${this.options.statePath}`);
	}

	async stop(): Promise<void> {
		if (this.stopping) return;
		this.stopping = true;
		notifyStopping();
		this.watchdog.stop();
		if (this.discoveryTimer) {
			clearInterval(this.discoveryTimer);
			this.discoveryTimer = null;
		}
		this.server?.stop(true);
		this.server = null;
		this.forwarder?.close();
		this.publicDb.close();
		await this.replicaLinks?.close();
		try {
			if (existsSync(this.options.socketPath)) unlinkSync(this.options.socketPath);
		} catch {
			// Ignore unlink race on shutdown.
		}
		log('info', 'Stopped cleanly');
	}

	status(): DataplaneStatus {
		return {
			ok: true,
			version: BUILD_VERSION,
			pid: process.pid,
			appliedStateVersion: this.state?.desiredStateVersion ?? null,
			digest: this.state?.digest ?? null,
			reloadedAt: this.reloadedAt,
			watchdogEnabled: this.watchdog.enabled,
			endpointsActive: (this.state?.serviceEndpoints.length ?? 0) + (this.state?.readEndpoints.length ?? 0),
			providersActive: this.state?.serviceProviders.length ?? 0,
			replicaLinksActive: this.state?.databaseReplicaLinks.length ?? 0,
			publicDbListenersActive: this.state?.publicDatabases.listeners.length ?? 0,
			discoveredPrimaries: [...this.discovered.entries()].map(([databaseId, info]) => ({
				databaseId,
				primaryNodeId: info.primaryNodeId,
				generation: info.generation,
			})),
		};
	}

	async loadFromDisk(): Promise<boolean> {
		if (!existsSync(this.options.statePath)) {
			log('info', `No state snapshot at ${this.options.statePath} yet; waiting for first reload`);
			return false;
		}
		const raw = readFileSync(this.options.statePath, 'utf8');
		const parsed = JSON.parse(raw) as DataplaneState;
		await this.apply(parsed);
		return true;
	}

	async apply(next: DataplaneState): Promise<void> {
		const certKey = next.nodeCertificate ? next.nodeCertificate.certPem : '';
		if (!this.forwarder || certKey !== this.certKeyFingerprint) {
			// Only rebuild the ServiceForwarder instance if the node's own self-signed leaf changed.
			this.forwarder?.close();
			this.forwarder = new ServiceForwarder({
				log: (level, msg) => log(level, msg),
				...(next.nodeCertificate ? { certificate: next.nodeCertificate } : {}),
			});
			this.replicaLinks?.close().catch(() => undefined);
			this.replicaLinks = new ReplicaLinkForwarder({
				root: join(next.dataDir || this.options.dataDir, 'replication'),
				log: (level, msg) => log(level, msg),
				...(next.nodeCertificate ? { certificate: next.nodeCertificate } : {}),
			});
			this.certKeyFingerprint = certKey;
		}

		const trust = toTrustMaterial(next.trust);
		const result = this.forwarder.converge(next.serviceEndpoints, next.serviceProviders, {
			readEndpoints: next.readEndpoints,
			trust,
			gatewayAllowed: next.gatewayAllowed,
			gateways: next.gateways,
		});
		await this.replicaLinks!.converge(next.databaseReplicaLinks, { trust });
		this.publicDb.converge(next.publicDatabases.listeners, {
			firewallReady: next.publicDatabases.firewallReady,
			helperOutdated: next.publicDatabases.helperOutdated,
			certificates: new Map(next.publicDatabases.certificates),
		});

		this.state = next;
		this.reloadedAt = new Date().toISOString();
		log(
			'info',
			`Applied dataplane v${next.desiredStateVersion} (started=${result.started} updated=${result.updated} stopped=${result.stopped} links=${next.databaseReplicaLinks.length} publicDb=${next.publicDatabases.listeners.length})`,
		);
	}

	private async startControlSocket(): Promise<void> {
		await fs.mkdir(dirname(this.options.socketPath), { recursive: true, mode: 0o770 });
		try {
			if (existsSync(this.options.socketPath)) unlinkSync(this.options.socketPath);
		} catch {
			// Ignore stale socket unlink error.
		}
		this.server = Bun.serve({
			unix: this.options.socketPath,
			fetch: async (request) => {
				const url = new URL(request.url);
				if (url.pathname === '/status' && request.method === 'GET') {
					return Response.json(this.status());
				}
				if (url.pathname === '/reload' && request.method === 'POST') {
					try {
						const loaded = await this.loadFromDisk();
						return Response.json({ ok: true, loaded, status: this.status() });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						log('error', `Reload failed: ${message}`);
						return Response.json({ ok: false, error: message }, { status: 500 });
					}
				}
				return new Response('Not Found', { status: 404 });
			},
		});
		await fs.chmod(this.options.socketPath, 0o660).catch(() => undefined);
	}

	private startDiscoveryLoop(): void {
		if (!this.options.pollDiscovery) return;
		// HA-FAST H42 (D305): a tick never overlaps the last one. Each probe has a 1.5 s timeout,
		// so on a slow peer ticks used to stack TLS handshakes.
		let busy = false;
		this.discoveryTimer = setInterval(() => {
			if (busy) return;
			busy = true;
			void this.tickDiscovery()
				.catch(() => undefined)
				.finally(() => {
					busy = false;
				});
		}, 1_500);
		this.discoveryTimer.unref();
	}

	/**
	 * Autonomous DB consumer discovery tick (HA-PLANES H31, W11 §6):
	 * asks member agents for `{role, generation}` over mTLS and swaps `ServiceForwarder` upstreams
	 * in place whenever the winning primary changes — with zero control-plane involvement.
	 */
	async tickDiscovery(): Promise<void> {
		const state = this.state;
		if (!state?.consumerDiscovery?.length || !this.options.pollDiscovery || !this.forwarder) return;
		try {
			const trust = toTrustMaterial(state.trust);
			const results = await this.options.pollDiscovery(state.consumerDiscovery, trust);
			let changed = false;
			const updatedEndpoints = state.serviceEndpoints.map((ep) => ({
				...ep,
				upstream: { ...ep.upstream },
			}));
			for (const res of results) {
				const prev = this.discovered.get(res.databaseId);
				this.discovered.set(res.databaseId, {
					primaryNodeId: res.primaryNodeId,
					generation: res.generation,
				});
				if (!res.upstream) continue;
				const entry = state.consumerDiscovery.find((item) => item.databaseId === res.databaseId);
				if (!entry) continue;
				if (res.generation < (entry.minGeneration ?? 0)) continue;
				const target = updatedEndpoints.find((ep) => ep.localPort === entry.localPort);
				if (!target) continue;
				const sameNode = res.upstream.nodeId === state.nodeId;
				const nextAddress = sameNode ? '127.0.0.1' : res.upstream.address;
				const nextPort = res.upstream.port;
				const nextFingerprint = sameNode ? null : res.upstream.fingerprint;
				const nextTrust = sameNode ? 'pinned' : trust ? 'install-ca' : 'pinned';
				if (
					target.upstream.nodeId !== res.upstream.nodeId ||
					target.upstream.address !== nextAddress ||
					target.upstream.port !== nextPort ||
					target.trust !== nextTrust ||
					(target.version ?? 0) < res.generation
				) {
					target.upstream = {
						nodeId: res.upstream.nodeId,
						address: nextAddress,
						port: nextPort,
					};
					target.tlsFingerprint = nextFingerprint;
					target.trust = nextTrust;
					target.version = Math.max((target.version ?? 0) + 1, res.generation);
					changed = true;
					if (!prev || prev.primaryNodeId !== res.primaryNodeId || prev.generation !== res.generation) {
						log(
							'info',
							`Consumer discovery re-pointed db=${res.databaseId} port=${entry.localPort} to primary=${res.upstream.nodeId} (${nextAddress}:${nextPort}) gen=${res.generation}`,
						);
					}
				}
			}
			if (changed) {
				state.serviceEndpoints = updatedEndpoints;
				this.forwarder.converge(state.serviceEndpoints, state.serviceProviders, {
					readEndpoints: state.readEndpoints,
					trust,
					gatewayAllowed: state.gatewayAllowed,
					gateways: state.gateways,
				});
			}
		} catch (error) {
			log('warn', `Consumer discovery tick failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}

export async function runDataplaneProcess(): Promise<void> {
	const statePath = process.env.YOAL_DATAPLANE_STATE ?? DEFAULT_DATAPLANE_STATE;
	const socketPath = process.env.YOAL_DATAPLANE_SOCKET ?? DEFAULT_DATAPLANE_SOCKET;
	const dataDir = process.env.YOAL_DATA_DIR ?? '/var/lib/yoal/agent';
	const { pollConsumerDiscovery } = await import('./member-rpc.ts').catch(() => ({
		pollConsumerDiscovery: undefined,
	}));
	const runtime = new DataplaneRuntime({
		statePath,
		socketPath,
		dataDir,
		pollDiscovery: pollConsumerDiscovery,
	});

	let resolveStop: (() => void) | null = null;
	const stopped = new Promise<void>((resolve) => {
		resolveStop = resolve;
	});
	const shutdown = () => {
		void runtime.stop().finally(() => resolveStop?.());
	};
	const signals = process as unknown as {
		once(event: 'SIGTERM' | 'SIGINT', listener: () => void): void;
	};
	signals.once('SIGTERM', shutdown);
	signals.once('SIGINT', shutdown);

	await runtime.start();
	await stopped;
}
