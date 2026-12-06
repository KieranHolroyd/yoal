import { describe, expect, test } from 'bun:test';
import { logDrainDetails, logDrainTable, type LogDrainView } from './log-drains.ts';

const drain: LogDrainView = {
	id: 'ldr_1',
	name: 'archive',
	kind: 'webhook',
	url: 'https://logs.example.com/in?api_key=***',
	format: 'ndjson',
	projectId: null,
	project: null,
	sources: ['runtime', 'build'],
	minLevel: 'warn',
	headerNames: ['Authorization'],
	signed: true,
	allowPrivateNetwork: false,
	enabled: true,
	status: 'failing',
	delivery: {
		deliveredLines: 12,
		deliveredBatches: 2,
		droppedLines: 3,
		droppedBatches: 1,
		attempts: 2,
		nextAttemptAt: '2026-11-07T10:00:10.000Z',
		lastDeliveredAt: '2026-11-07T09:59:00.000Z',
		lastError: 'logs.example.com answered HTTP 503',
		lastErrorAt: '2026-11-07T10:00:00.000Z',
		failingSince: '2026-11-07T10:00:00.000Z',
	},
	createdAt: '2026-11-07T09:00:00.000Z',
	updatedAt: '2026-11-07T09:00:00.000Z',
};

describe('log drain output', () => {
	test('table and details show status, counters and the error but no secrets', () => {
		const table = logDrainTable([drain]);
		expect(table).toContain('ldr_1');
		expect(table).toContain('webhook/ndjson');
		expect(table).toContain('12 sent, 3 dropped');
		const details = logDrainDetails(drain);
		expect(details).toContain('signed (X-Yoal-Signature)');
		expect(details).toContain('org: runtime,build ≥ warn');
		expect(details).toContain('Authorization (values hidden)');
		expect(details).toContain('attempt 3');
		expect(details).toContain('HTTP 503');
	});
});
