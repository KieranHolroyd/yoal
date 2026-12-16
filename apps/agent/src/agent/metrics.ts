/**
 * The Prometheus text served on the agent socket at `/metrics`. Methods of `AgentRuntime`, attached
 * to its prototype in agent-runtime.ts.
 */

import type { AgentRuntime } from './agent-runtime.ts';

export const metricsMethods = {
	metricsText(this: AgentRuntime): string {
		const telemetry = this.telemetry?.stats;
		const workloadReports = this.workloads.currentReports();
		const measurements: Array<[string, string, 'counter' | 'gauge', number]> = [
			['yoal_agent_caddy_up', 'Whether the Caddy admin API is reachable.', 'gauge', this.caddyOk ? 1 : 0],
			['yoal_agent_routes', 'Routes in the current desired state.', 'gauge', this.desired?.routes.length ?? 0],
			['yoal_agent_releases', 'Verified releases on disk.', 'gauge', this.releases.listReleases().length],
			[
				'yoal_agent_workloads_total',
				'Workloads reported by this node.',
				'gauge',
				workloadReports.length,
			],
			[
				'yoal_agent_workloads_running',
				'Workloads currently running.',
				'gauge',
				workloadReports.filter((report) => report.status === 'running').length,
			],
			[
				'yoal_agent_desired_state_version',
				'Version of the last pulled desired state.',
				'gauge',
				this.desired?.version ?? 0,
			],
			['yoal_agent_actual_state_version', 'Version this agent has converged to.', 'gauge', this.actualStateVersion],
			[
				'yoal_agent_reconcile_last_attempt_timestamp_seconds',
				'Unix time of the last reconcile attempt.',
				'gauge',
				this.lastReconcileAttemptAt / 1000,
			],
			[
				'yoal_agent_reconcile_last_success_timestamp_seconds',
				'Unix time of the last successful reconcile.',
				'gauge',
				this.lastReconcileSuccessAt / 1000,
			],
			[
				'yoal_agent_reconcile_failures_total',
				'Desired-state pulls or converges that failed.',
				'counter',
				this.reconcileFailures,
			],
			[
				'yoal_agent_heartbeat_failures_total',
				'Heartbeats that could not be delivered.',
				'counter',
				this.heartbeatFailures,
			],
			[
				'yoal_agent_telemetry_flush_failures_total',
				'Telemetry batches that could not be delivered.',
				'counter',
				telemetry?.flushFailures ?? 0,
			],
			[
				'yoal_agent_telemetry_batches_sent_total',
				'Telemetry batches delivered to the control plane.',
				'counter',
				telemetry?.batchesSent ?? 0,
			],
			[
				'yoal_agent_telemetry_buckets_dropped_total',
				'Telemetry buckets dropped to keep memory bounded.',
				'counter',
				telemetry?.dropped ?? 0,
			],
			[
				'yoal_agent_telemetry_spool_queued',
				'Buckets waiting in the bounded on-disk telemetry spool.',
				'gauge',
				telemetry?.spoolQueued ?? 0,
			],
			[
				'yoal_agent_telemetry_spool_bytes',
				'Bytes used by the bounded on-disk telemetry spool.',
				'gauge',
				telemetry?.spoolBytes ?? 0,
			],
			[
				'yoal_agent_telemetry_spool_dropped_total',
				'Buckets dropped when the telemetry spool reached its bound.',
				'counter',
				telemetry?.spoolDropped ?? 0,
			],
			[
				'yoal_agent_database_samples_dropped_total',
				'Database samples and snapshots dropped to keep memory bounded.',
				'counter',
				this.databaseStats.dropped,
			],
			[
				'yoal_agent_storage_samples_dropped_total',
				'Storage samples and snapshots dropped to keep memory bounded.',
				'counter',
				this.storageStats.dropped,
			],
			[
				'yoal_agent_broker_samples_dropped_total',
				'Broker samples and stream listings dropped to keep memory bounded.',
				'counter',
				this.brokerStats.dropped,
			],
		];

		const lines: string[] = [];
		for (const [name, help, type, value] of measurements) {
			lines.push(`# HELP ${name} ${help}`);
			lines.push(`# TYPE ${name} ${type}`);
			lines.push(`${name} ${formatMetric(value)}`);
		}
		lines.push('# HELP yoal_agent_build_info Agent build metadata.');
		lines.push('# TYPE yoal_agent_build_info gauge');
		lines.push(`yoal_agent_build_info{version="${escapeLabel(this.config.agentVersion)}"} 1`);
		return `${lines.join('\n')}\n`;
	},
};

export type MetricsMethods = typeof metricsMethods;

export function metricsHeaders(): Record<string, string> {
	return { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' };
}

function formatMetric(value: number): string {
	return Number.isFinite(value) ? String(value) : '0';
}

function escapeLabel(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
