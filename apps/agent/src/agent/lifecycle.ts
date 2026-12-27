/**
 * Start-up, signal handling, shutdown and the agent socket (`/metrics`, `/healthz`, site verify).
 * Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { startAnalyticsSink } from '../analytics-sink.ts';
import { createClientIpHasher, EdgeRequestLogs } from '../edge-request-logs.ts';
import { OtlpLogsReceiver } from '../otlp-logs.ts';
import { notifyReady, notifyStopping, startWatchdog } from '../sd-notify.ts';
import { TelemetryClient } from '../telemetry.ts';
import { handleSiteRequest, normalizeHost } from '../verify.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { metricsHeaders } from './metrics.ts';
import { requestPath, errorText, log } from './util.ts';

export const lifecycleMethods = {
	async run(this: AgentRuntime): Promise<void> {
		// Register the stop promise before starting so a signal during startup cannot be lost.
		const stopped = new Promise<void>((resolve) => {
			this.resolveShutdown = resolve;
		});
		try {
			await this.start();
			await stopped;
		} finally {
			await this.shutdown();
		}
	},

	beginShutdown(this: AgentRuntime): void {
		if (this.stopping) return;
		this.stopping = true;
		void this.drainThenStop();
	},

	/**
	 * HA-PLAN H19/I15: an ingress answers `503 draining` for `ingress.drainSeconds` while it still
	 * serves, then stops. A worker and a single-node install without ingress settings stop at once.
	 */
	async drainThenStop(this: AgentRuntime): Promise<void> {
		try {
			if (this.ingress) {
				log('info', `Draining ingress for ${this.ingress.drainSeconds}s before stopping`);
				await this.lameDuck.begin('shutdown');
			}
		} finally {
			this.running = false;
			this.shutdownController.abort();
			this.resolveShutdown?.();
		}
	},

	async start(this: AgentRuntime): Promise<void> {
		await fs.mkdir(this.config.dataDir, { recursive: true, mode: 0o755 });
		await this.releases.init();
		this.ingressSecrets = this.ingressSecretsStore.load();
		this.memberArbiter.loadCached();
		await this.control.load();

		const cached = await this.store.readCached();
		if (cached) {
			if (cached.state.nodeId !== this.config.nodeId) {
				log(
					'warn',
					`Ignoring cached desired state for node ${cached.state.nodeId}; this is ${this.config.nodeId}`,
				);
			} else {
				// Before anything converges from the cache: a fresh contact time must not fence, a stale one must.
				await this.runLease.load();
				this.desired = cached.state;
				this.desiredEtag = cached.etag;
				this.ingress = cached.state.ingress ?? null;
				this.applyStudio(cached.state.studio);
				this.applyConsole(cached.state.containerConsole);
				this.mail.apply(cached.state.mail);
				this.poolIdentity.apply(cached.state.identity);
				await this.aiGatewaySync.apply(cached.state.aiGateway).catch((err) => {
					log('warn', `Could not write AI gateway state: ${errorText(err)}`);
				});
				log('info', `Loaded cached desired state v${cached.state.version}`);
			}
		}

		await this.checkCaddy();
		await this.startServer();
		this.identity.start();

		// docs/LOGS.md LP6: access records ride the same tail as the aggregates, which still see
		// every line. Only with an access log configured (YOAL_CADDY_ACCESS_LOG) and the flag on.
		const logsSecret = this.config.edgeRequestLogs || this.config.otlpLogs ? this.logsSecret() : null;
		if (this.config.caddyAccessLog && this.config.edgeRequestLogs && logsSecret) {
			this.edgeRequestLogs = new EdgeRequestLogs({
				batcher: this.logRecords,
				hashIp: createClientIpHasher(logsSecret),
				knownHost: (host) => this.accessLogHosts.has(host),
				sampleRate: (host) => this.accessLogHosts.get(host),
			});
		}
		if (this.config.otlpLogs && logsSecret) {
			this.otlpLogs = new OtlpLogsReceiver({
				batcher: this.logRecords,
				secret: logsSecret,
				workloadOnNode: (id) => Boolean(this.desired?.workloads.some((workload) => workload.id === id)),
			});
		}

		if (this.config.caddyAccessLog) {
			this.telemetry = new TelemetryClient({
				controlUrl: this.config.controlUrl,
				nodeToken: this.config.nodeToken,
				nodeId: this.config.nodeId,
				accessLogPath: this.config.caddyAccessLog,
				// HA-PLAN H28: pending buckets survive a control-plane outage on disk, bounded so a
				// long outage cannot fill the node. The gap list rides the next telemetry POST.
				spoolDir: join(this.config.dataDir, 'telemetry-spool'),
				spoolMaxBuckets: this.config.telemetrySpoolBuckets,
				spoolMaxBytes: this.config.telemetrySpoolBytes,
				// Access-log aggregation is the request signal scale-to-zero measures (FN4). Resolve
				// first, then record activity, so telemetry behaviour itself is unchanged.
				resolveProject: (host) => {
					const projectId = this.projectByHost.get(normalizeHost(host)) ?? null;
					if (projectId) this.functions.noteActivity(projectId);
					return projectId;
				},
				onAccessEntry: this.edgeRequestLogs?.consume ?? null,
			});
		}

		// Function hosts POST Analytics Engine datapoints and tail events here over an `external`
		// service. The sink is independent of the access-log tail (a binding writes even with no
		// Caddy log configured) and a bind failure is logged, not fatal: telemetry must never keep
		// the agent from booting.
		try {
			this.analyticsSink = startAnalyticsSink({
				port: this.config.functionAnalyticsPort,
				record: (event) => this.telemetry?.recordAnalytics(event),
				recordTail: (event) => this.telemetry?.recordTail(event),
				...(this.otlpLogs ? { otlp: this.otlpLogs.handle } : {}),
				log,
			});
		} catch (error) {
			log(
				'warn',
				`Analytics Engine sink unavailable on 127.0.0.1:${this.config.functionAnalyticsPort}: ${errorText(error)}`,
			);
		}

		// Bun's process typings only augment `memoryPressure`; the Node signal overloads still work
		// at runtime, so go through a narrow structural type here.
		const signals = process as unknown as {
			once(event: 'SIGTERM' | 'SIGINT', listener: () => void): void;
		};
		signals.once('SIGTERM', () => this.beginShutdown());
		signals.once('SIGINT', () => this.beginShutdown());

		this.loops = [
			this.reconcileLoop(),
			this.heartbeatLoop(),
			this.offlineDrillLoop(),
			this.certificateLoop(),
			this.identityLoop(),
			this.telemetryLoop(),
			this.logRecordsLoop(),
			this.databaseStatsLoop(),
			this.databaseBackupLoop(),
			this.appVolumeLoop(),
			this.shareMountLoop(),
			this.volumeProfileLoop(),
			this.poolLoop(),
			this.nodeEnvLoop(),
			this.linkTestLoop(),
			this.runLeaseLoop(),
			this.ingressHealthLoop(),
			this.databasePitrLoop(),
			this.databaseRotationLoop(),
			this.databaseCredentialLoop(),
			this.databasePoolerRestartLoop(),
			this.databaseReplicationLoop(),
			this.databaseDurabilityLoop(),
			this.nodeUpdateLoop(),
			this.storageAdminLoop(),
			this.storageStatsLoop(),
			this.storageReplicator.run(this.shutdownController.signal),
			this.brokerStatsLoop(),
			this.kubernetesLoop(),
			this.functions.run(() => this.desired, this.shutdownController.signal),
			this.functionQueues.run(() => this.desired, this.shutdownController.signal),
			this.eventPublisher.run(() => this.desired, this.shutdownController.signal),
			this.nodeTasks.run(() => this.desired, this.shutdownController.signal),
			this.uptimeProbes.run(this.shutdownController.signal),
			this.jobs.run(() => this.desired && this.gatewayNetworks.fill(this.desired), this.shutdownController.signal),
			this.releaseCommands.run(() => this.desired && this.gatewayNetworks.fill(this.desired), this.shutdownController.signal),
		];
		if (this.config.logDrain)
			this.loops.push(this.logDrain.run(() => this.desired, this.shutdownController.signal));
		if (this.config.platformLogDrain)
			this.loops.push(this.platformLogDrain.run(this.shutdownController.signal));
		this.watchdog = startWatchdog();
		notifyReady(`agent ${this.config.agentVersion} for ${this.config.nodeId}`);
		log(
			'info',
			`Agent ${this.config.agentVersion} for ${this.config.nodeId} running (control ${this.config.controlUrl})`,
		);
	},

	async shutdown(this: AgentRuntime): Promise<void> {
		log('info', 'Shutting down');
		notifyStopping();
		this.watchdog.stop();
		this.shutdownController.abort();
		await Promise.allSettled(this.loops);
		this.brokerStats.close();
		// Stop the sink before the telemetry client so its last flush carries any buffered events.
		this.analyticsSink?.stop();
		this.analyticsSink = null;
		await this.telemetry?.stop().catch(() => undefined);
		// The tail's last lines and any OTLP records still buffered; best effort on the way out.
		await this.logRecords.flush().catch(() => undefined);
		await this.studioUpdates;
		if (this.studioFront) (await this.studioFront.catch(() => null))?.stop();
		this.consoleFront?.stop();
		this.identity.stop();
		await this.mail.close();
		await this.poolIdentity.close();
		await this.memberRpc.close();
		// Never stop `yoal-dataplane.service` on agent shutdown (I18): active DB connections and
		// replication streams stay live across agent restarts, crashes and upgrades.
		this.serviceForwarder.close();
		this.publicDb.close();
		this.certificateDelivery.close();
		await this.replicaLinks.close();
		this.server?.stop(true);
		this.server = null;
		await fs.rm(this.config.agentSocket, { force: true }).catch(() => undefined);
		log('info', 'Stopped');
	},

	async startServer(this: AgentRuntime): Promise<void> {
		await fs.mkdir(dirname(this.config.agentSocket), { recursive: true, mode: 0o755 });
		await fs.rm(this.config.agentSocket, { force: true }).catch(() => undefined);

		this.server = Bun.serve({
			unix: this.config.agentSocket,
			fetch: (request) => this.handleRequest(request),
		});
		await fs.chmod(this.config.agentSocket, 0o660).catch(() => undefined);
		log('info', `Listening on unix/${this.config.agentSocket}`);
	},

	handleRequest(this: AgentRuntime, request: Request): Response {
		const path = requestPath(request.url);
		if (path === '/metrics') return new Response(this.metricsText(), { headers: metricsHeaders() });
		if (path === '/healthz') {
			const reports = this.workloads.currentReports();
			return Response.json({
				ok: true,
				nodeId: this.config.nodeId,
				caddyOk: this.caddyOk,
				desiredStateVersion: this.desired?.version ?? 0,
				actualStateVersion: this.actualStateVersion,
				workloads: {
					total: reports.length,
					running: reports.filter((report) => report.status === 'running').length,
				},
				lastReconcileSuccessAt: this.lastReconcileSuccessAt,
			});
		}
		return handleSiteRequest(request, {
			state: this.desired,
			cookieName: this.config.cookieName,
			insecureHttp: this.config.insecureHttp,
			usedTokens: this.usedTokens,
			accessCookieName: this.config.accessCookieName,
			accessJwtSecret: this.ingressSecrets?.accessJwtSecret ?? this.config.accessJwtSecret,
			accessCache: this.accessCache,
		});
	},
};

export type LifecycleMethods = typeof lifecycleMethods;
