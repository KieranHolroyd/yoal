/** Prometheus text helpers for the agent socket's `/metrics`. */

export function metricsHeaders(): Record<string, string> {
	return { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'cache-control': 'no-store' };
}

export function formatMetric(value: number): string {
	return Number.isFinite(value) ? String(value) : '0';
}

export function escapeLabel(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
