/**
 * Log records (docs/LOGS.md LP6, LP7), access-log telemetry and the database/storage/broker
 * samplers. Methods of `AgentRuntime`, attached to its prototype in agent-runtime.ts.
 */

import { join } from 'node:path';
import { BROKER_STATS_INTERVAL_MS } from '../broker-stats.ts';
import { DATABASE_STATS_INTERVAL_MS } from '../database-stats.ts';
import { loadLogsSecret, LOG_RECORDS_INTERVAL_MS, runLogRecordsLoop } from '../log-records.ts';
import { STORAGE_STATS_INTERVAL_MS } from '../storage-stats.ts';
import {
	postTelemetryBatch,
	runTelemetryLoop,
	TELEMETRY_FLUSH_INTERVAL_MS,
	TELEMETRY_POLL_MAX_MS,
	TELEMETRY_POLL_MIN_MS,
	TELEMETRY_START_RETRY_MS,
} from '../telemetry.ts';
import type { AgentRuntime } from './agent-runtime.ts';
import { errorText, sleep, log } from './util.ts';

export const telemetryMethods = {
	/** The node-local logs secret, created on first use. Null (and logged once) when the data dir refuses it. */
	logsSecret(this: AgentRuntime): Buffer | null {
		if (this.logsSecretValue !== undefined) return this.logsSecretValue;
		try {
			this.logsSecretValue = loadLogsSecret(this.config.dataDir);
		} catch (error) {
			log('warn', `Log records disabled: cannot create ${join(this.config.dataDir, 'logs.key')}: ${errorText(error)}`);
			this.logsSecretValue = null;
		}
		return this.logsSecretValue;
	},

	/**
	 * Ship buffered access, OTLP and AI server lifecycle records on demand (D500): parks with zero
	 * wakeups while empty, coalesces up to 2 s (the live-tail floor in docs/LOGS.md §2), or flushes
	 * immediately when a target fills a 1,000-record POST batch.
	 */
	async logRecordsLoop(this: AgentRuntime): Promise<void> {
		await runLogRecordsLoop(
			{
				batcher: this.logRecords,
				intervalMs: LOG_RECORDS_INTERVAL_MS,
				onError: (error) => log('warn', `Log records flush failed: ${errorText(error)}`),
			},
			this.shutdownController.signal,
		);
	},

	async telemetryLoop(this: AgentRuntime): Promise<void> {
		const client = this.telemetry;
		if (!client) return;
		await runTelemetryLoop(
			{
				client,
				minPollMs: TELEMETRY_POLL_MIN_MS,
				maxPollMs: TELEMETRY_POLL_MAX_MS,
				startRetryMs: TELEMETRY_START_RETRY_MS,
				flushIntervalMs: TELEMETRY_FLUSH_INTERVAL_MS,
				onStarted: () => {
					this.telemetryStartWarned = false;
					log('info', `Aggregating access log ${this.config.caddyAccessLog}`);
				},
				onStartError: (error) => {
					if (!this.telemetryStartWarned) {
						this.telemetryStartWarned = true;
						log('warn', `Waiting for access log: ${errorText(error)}`);
					}
				},
				onFlushError: (error) => log('warn', `Telemetry flush failed: ${errorText(error)}`),
				onPollError: (error) => log('warn', `Telemetry tail failed: ${errorText(error)}`),
			},
			this.shutdownController.signal,
		);
	},

	/**
	 * Managed database samples (D57). Independent of the access-log tail, so a node without Caddy
	 * access logging still reports its databases. Credentials stay in the runtime's memory.
	 */
	async databaseStatsLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(DATABASE_STATS_INTERVAL_MS, this.shutdownController.signal);
			if (!this.running) break;
			try {
				await this.databaseStats.sample();
			} catch (error) {
				log('warn', `Database sampling failed: ${errorText(error)}`);
			}
			try {
				await this.databaseStats.flush((payload) =>
					postTelemetryBatch(
						{
							controlUrl: this.config.controlUrl,
							nodeToken: this.config.nodeToken,
							nodeId: this.config.nodeId,
						},
						payload,
					),
				);
			} catch (error) {
				log('warn', `Database telemetry flush failed: ${errorText(error)}`);
			}
		}
	},

	/** Object storage usage and per-bucket snapshots (S7), riding the telemetry batch. */
	async storageStatsLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(STORAGE_STATS_INTERVAL_MS, this.shutdownController.signal);
			if (!this.running) break;
			try {
				await this.storageStats.sample();
			} catch (error) {
				log('warn', `Storage sampling failed: ${errorText(error)}`);
			}
			try {
				await this.storageStats.flush((payload) =>
					postTelemetryBatch(
						{
							controlUrl: this.config.controlUrl,
							nodeToken: this.config.nodeToken,
							nodeId: this.config.nodeId,
						},
						payload,
					),
				);
			} catch (error) {
				log('warn', `Storage telemetry flush failed: ${errorText(error)}`);
			}
		}
	},

	/** Managed broker samples and stream listings (D123), riding the telemetry batch. */
	async brokerStatsLoop(this: AgentRuntime): Promise<void> {
		while (this.running) {
			await sleep(BROKER_STATS_INTERVAL_MS, this.shutdownController.signal);
			if (!this.running) break;
			try {
				await this.brokerStats.sample(this.shutdownController.signal);
			} catch (error) {
				log('warn', `Broker sampling failed: ${errorText(error)}`);
			}
			try {
				await this.brokerStats.flush((payload) =>
					postTelemetryBatch(
						{
							controlUrl: this.config.controlUrl,
							nodeToken: this.config.nodeToken,
							nodeId: this.config.nodeId,
						},
						payload,
					),
				);
			} catch (error) {
				log('warn', `Broker telemetry flush failed: ${errorText(error)}`);
			}
		}
	},
};

export type TelemetryMethods = typeof telemetryMethods;
