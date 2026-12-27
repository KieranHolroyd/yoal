import {
	databaseReportedMetrics,
	jobRunDone,
	type JobRunView,
	isTerminalOperation,
	isTerminalFlow,
	type FlowRunView,
	type DatabaseMetricPoint,
	type DatabaseView,
	nodeTaskLimits,
	type NodeTaskResultMap,
	type NodeTaskView,
	type StorageGrant,
	type BrokerMetricPoint,
	type StorageMetricPoint,
	type OperationItemView,
	type OperationView,
	type Principal,
	haInitSteeringDrivers,
} from '@yoal/contracts';
import { core } from '../core';

/** Helpers shared by several MCP tool modules: metric summaries, node-task replies and defaults. */

/** The steering drivers `ha init` offers (never `direct`). */
export type HaInitSteering = (typeof haInitSteeringDrivers)[number];

export const round = (value: number, digits: number) => Number(value.toFixed(digits));

/** A log window as ISO times, so an agent can quote it back. */
export const isoWindow = (window: { from: number; to: number }) => ({
	from: new Date(window.from).toISOString(),
	to: new Date(window.to).toISOString(),
});

/**
 * Last-hour health for `get_database`, from the agent's 1-minute samples (D57). Telemetry
 * failures degrade to a note: the database view itself is still useful.
 */
export async function databaseLastHour(
	principal: Principal,
	{ name, engine, storageMb }: Pick<DatabaseView, 'name' | 'engine' | 'storageMb'>,
) {
	const to = Date.now();
	let points: DatabaseMetricPoint[];
	try {
		points = await core.databases.metrics(principal, name, { from: to - 3_600_000, to, interval: '1m' });
	} catch (error) {
		return { note: `Metrics are unavailable: ${(error as Error).message ?? String(error)}` };
	}
	if (points.length === 0)
		return { note: 'No samples in the last hour yet. The agent reports once a minute after the database is running.' };
	const sorted = [...points].sort((a, b) => a.bucket.localeCompare(b.bucket));
	const latest = sorted[sorted.length - 1]!;
	const sum = (key: keyof Omit<DatabaseMetricPoint, 'bucket'>) => sorted.reduce((total, point) => total + point[key], 0);
	const reported = databaseReportedMetrics(engine);
	const perMinute = (key: keyof Omit<DatabaseMetricPoint, 'bucket'>) => round(sum(key) / sorted.length, 1);
	const hit = sum('blksHit');
	const read = sum('blksRead');
	return {
		samples: sorted.length,
		latestAt: latest.bucket,
		up: latest.up >= 0.5,
		sizeBytes: latest.sizeBytes,
		storageBudgetBytes: storageMb * 1024 * 1024,
		storageUsedRatio: round(latest.sizeBytes / (storageMb * 1024 * 1024), 4),
		connections: {
			total: latest.connectionsTotal,
			...(reported.has('connectionsActive') ? { active: latest.connectionsActive, idle: latest.connectionsIdle } : {}),
			max: latest.maxConnections,
			usedRatio: latest.maxConnections > 0 ? round(latest.connectionsTotal / latest.maxConnections, 4) : null,
		},
		cacheHitRatio: hit + read > 0 ? round(hit / (hit + read), 4) : null,
		// Only what this engine reports (D524): a missing figure is not a zero.
		...(reported.has('xactCommit') ? { commitsPerMinute: perMinute('xactCommit'), rollbacksPerMinute: perMinute('xactRollback') } : {}),
		...(reported.has('deadlocks') ? { deadlocks: sum('deadlocks') } : {}),
		...(reported.has('queries') ? { queriesPerMinute: perMinute('queries') } : {}),
		...(reported.has('slowQueries') ? { slowQueries: sum('slowQueries') } : {}),
		...(reported.has('failedQueries') ? { failedQueries: sum('failedQueries') } : {}),
		...(reported.has('items') ? { items: latest.items } : {}),
		...(reported.has('engineMemoryBytes')
			? { engineMemoryBytes: latest.engineMemoryBytes, engineMemoryLimitBytes: latest.engineMemoryLimitBytes }
			: {}),
		...(reported.has('evictedKeys') ? { evictedKeys: sum('evictedKeys'), expiredKeys: sum('expiredKeys') } : {}),
	};
}

/** Last-hour usage for `get_storage`, from the agent's 1-minute samples (S7). Failures degrade to a note. */
export async function storageLastHour(principal: Principal, name: string, storageMb: number) {
	const to = Date.now();
	let points: StorageMetricPoint[];
	try {
		points = await core.storage.metrics(principal, name, { from: to - 3_600_000, to, interval: '1m' });
	} catch (error) {
		return { note: `Metrics are unavailable: ${(error as Error).message ?? String(error)}` };
	}
	if (points.length === 0)
		return { note: 'No samples in the last hour yet. The agent reports once a minute after the instance is running.' };
	const sorted = [...points].sort((a, b) => a.bucket.localeCompare(b.bucket));
	const latest = sorted[sorted.length - 1]!;
	const budget = storageMb * 1024 * 1024;
	return {
		samples: sorted.length,
		latestAt: latest.bucket,
		up: latest.up >= 0.5,
		usedBytes: latest.usedBytes,
		storageBudgetBytes: budget,
		storageUsedRatio: round(latest.usedBytes / budget, 4),
		objects: latest.objects,
		buckets: latest.bucketCount,
		memoryBytes: latest.memoryBytes,
	};
}

/** Last-hour summary for `get_broker_metrics`, from the agent's 1-minute samples (D123). */
export async function brokerLastHour(principal: Principal, name: string, storageMb: number) {
	const to = Date.now();
	let points: BrokerMetricPoint[];
	try {
		points = await core.brokers.metrics(principal, name, { from: to - 3_600_000, to, interval: '1m' });
	} catch (error) {
		return { note: `Metrics are unavailable: ${(error as Error).message ?? String(error)}` };
	}
	if (points.length === 0)
		return {
			note: 'No samples in the last hour. The agent reports once a minute while the broker runs, and only when the telemetry store is installed.',
		};
	const sorted = [...points].sort((a, b) => a.bucket.localeCompare(b.bucket));
	const latest = sorted[sorted.length - 1]!;
	const budget = storageMb * 1024 * 1024;
	const sum = (key: 'published' | 'messagesIn' | 'messagesOut' | 'slowConsumers') =>
		sorted.reduce((total, point) => total + point[key], 0);
	return {
		samples: sorted.length,
		latestAt: latest.bucket,
		up: latest.up >= 0.5,
		uptimeRatio: round(sorted.reduce((total, point) => total + point.up, 0) / sorted.length, 4),
		connections: latest.connections,
		streams: latest.streams,
		consumers: latest.consumers,
		storeBytes: latest.storeBytes,
		storeBudgetBytes: budget,
		storeUsedRatio: round(latest.storeBytes / budget, 4),
		messages: latest.messages,
		pending: latest.pending,
		ackPending: latest.ackPending,
		redelivered: latest.redelivered,
		oldestMessageAgeSeconds: latest.oldestAgeSeconds,
		peakBacklog: Math.max(...sorted.map((point) => point.pending + point.ackPending)),
		lastHour: {
			published: sum('published'),
			messagesIn: sum('messagesIn'),
			messagesOut: sum('messagesOut'),
			slowConsumers: sum('slowConsumers'),
		},
		memoryBytes: latest.memoryBytes,
	};
}

/** Seconds `get_node_task` may hold the call open, as the REST `?wait=` cap. */
export const NODE_TASK_MAX_WAIT_SECONDS = 25;

/** `YOAL_Q_<queue>` is the JetStream stream behind a function queue (D112). */
export const queueStream = (queue: string) => `YOAL_Q_${queue}`;

/**
 * A node task (D124) as an agent sees it: id, status, the node's result once it has one, and
 * what to do next. A task still pending/running after the wait points at `get_node_task`.
 */
/** A job run for an MCP reply: the run, its newest output once it finished, and what to do next. */
export function describeJobRun(principal: Principal, project: ReturnType<typeof core.projects.requireRow>, run: JobRunView) {
	if (!jobRunDone(run.status))
		return {
			run,
			nextSteps: [
				`The run is ${run.status}. Call get_job_run with project "${project.slug}", runId "${run.id}" and waitSeconds up to ${NODE_TASK_MAX_WAIT_SECONDS} for the result; do not run it again, that would start a second run.`,
			],
		};
	let output: string[] | undefined;
	try {
		output = core.jobs.runLogs(principal, project, run.id, { limit: 100 }).events.map((event) => `${event.stream === 'stderr' ? '[stderr] ' : ''}${event.message}`);
	} catch {
		// Without logs:read the run itself is still useful.
	}
	return { run, ...(output ? { output } : {}) };
}

export function describeNodeTask(task: NodeTaskView) {
	const base = { taskId: task.id, kind: task.kind, status: task.status, target: task.target };
	if (task.status === 'failed')
		return { ...base, error: task.error, nextSteps: ['The node reported a failure; fix the cause above and run the tool again.'] };
	if (task.status !== 'succeeded' || task.result === null)
		return {
			...base,
			nextSteps: [
				`The node has not reported a result yet (${task.status}). Call get_node_task with id "${task.id}" and waitSeconds up to ${NODE_TASK_MAX_WAIT_SECONDS} to get it; do not re-run the tool, that would queue it twice.`,
			],
		};
	return { ...base, result: task.result, nextSteps: nodeTaskNextSteps(task) };
}

export function nodeTaskNextSteps(task: NodeTaskView): string[] {
	const broker = task.target.name;
	switch (task.kind) {
		case 'broker.queue.create': {
			const result = task.result as NodeTaskResultMap['broker.queue.create'];
			return [
				result.created ? `Created stream ${result.stream} on ${broker}.` : `Stream ${result.stream} already existed on ${broker}; nothing changed.`,
				'Functions bind it with a queue producer/consumer of the same name (the broker must be attached to the function project). Send a test message with send_queue_message.',
			];
		}
		case 'broker.queue.send': {
			const result = task.result as NodeTaskResultMap['broker.queue.send'];
			const input = task.input as { queue?: string };
			return [
				`Stored ${result.sent} message${result.sent === 1 ? '' : 's'} in ${result.stream} (seq ${result.seqs.slice(0, 10).join(', ')}${result.seqs.length > 10 ? ', …' : ''}). A consumer function attached to queue "${input.queue ?? ''}" receives ${result.sent === 1 ? 'it' : 'them'} like any other message.`,
				`Call peek_queue_messages({ broker: "${broker}", queue: "${input.queue ?? ''}" }) to see messages still waiting (a work queue drops acknowledged ones), or get_broker_queues for counts and consumer backlog. Check the consumer's get_logs for its handling.`,
			];
		}
		case 'broker.queue.redrive': {
			const result = task.result as NodeTaskResultMap['broker.queue.redrive'];
			const input = task.input as { from?: string; to?: string };
			return [
				`Moved ${result.moved} message${result.moved === 1 ? '' : 's'} from "${input.from ?? ''}" to "${input.to ?? ''}".`,
				result.remaining > 0
					? `${result.remaining} remain in "${input.from ?? ''}"; call redrive_queue again to move more.`
					: `"${input.from ?? ''}" is empty now. Follow the consumer with get_broker_queues and get_logs.`,
			];
		}
		case 'broker.stream.peek': {
			const result = task.result as NodeTaskResultMap['broker.stream.peek'];
			return [
				`${result.messages.length} of ${result.total} message${result.total === 1 ? '' : 's'} held in ${result.stream} (seq ${result.firstSeq}–${result.lastSeq}). Peeking does not consume or acknowledge anything.`,
				...(result.messages.some((message) => message.truncated) ? [`Bodies over ${nodeTaskLimits.peekBodyBytes / 1024} KiB are cut (truncated: true).`] : []),
				...(result.messages.some((message) => message.encoding === 'base64') ? ['Bodies that are not UTF-8 are base64 (encoding: "base64").'] : []),
				result.nextSeq !== null ? `More messages follow: call peek_queue_messages with fromSeq ${result.nextSeq}.` : 'That is the end of the stream.',
			];
		}
		case 'function.invoke': {
			const result = task.result as NodeTaskResultMap['function.invoke'];
			return [
				`${result.status} ${result.statusText} in ${Math.round(result.durationMs)} ms${result.coldStart ? ' (cold start: this request started the idle host)' : ''}.`,
				...(result.truncated ? [`The response body was cut at ${nodeTaskLimits.responseBodyBytes / 1024} KiB of ${result.size} bytes.`] : []),
				...(result.encoding === 'base64' ? ['The body is not UTF-8, so it is base64.'] : []),
				...(result.status >= 500 ? [`Read the function's errors with get_logs({ project: "${task.target.name}", level: "error" }).`] : []),
			];
		}
		case 'function.scheduled': {
			const result = task.result as NodeTaskResultMap['function.scheduled'];
			return [
				result.error
					? `The scheduled handler failed (${result.status}): ${result.error}. See get_logs({ project: "${task.target.name}" }).`
					: `The scheduled handler finished in ${Math.round(result.durationMs)} ms${result.coldStart ? ' (cold start)' : ''}. Its console output is in get_logs({ project: "${task.target.name}" }).`,
			];
		}
		default:
			return ['Done.'];
	}
}

/** `attach_storage` without grants: read-write on the instance's only bucket, else ask for grants. */
export function defaultStorageGrants(principal: Principal, name: string): StorageGrant[] {
	const buckets = core.storage.get(principal, name).buckets.filter((bucket) => bucket.state === 'ready');
	if (buckets.length === 1) return [{ bucket: buckets[0]!.name, mode: 'read-write' }];
	throw new Error(
		buckets.length === 0
			? `Storage "${name}" has no buckets yet. Create one with create_bucket, then attach.`
			: `Storage "${name}" has ${buckets.length} buckets (${buckets.map((bucket) => bucket.name).join(', ')}). Pass grants to pick which ones.`,
	);
}

/** A flow run (docs/FLOWS.md) as a tool result: status, where it is, and what to do next. */
export const flowResult = (flow: FlowRunView) => ({
	operationId: flow.id,
	kind: flow.kind,
	status: flow.status,
	step: flow.step,
	waitingFor: flow.waitingFor,
	detail: flow.detail,
	error: flow.error,
	result: flow.result,
	steps: (flow.steps ?? []).map((entry) => ({ step: entry.step, event: entry.event, detail: entry.detail, at: entry.at })),
	...(isTerminalFlow(flow.status)
		? {}
		: { nextSteps: [`Still running (step "${flow.step}"). Call get_task with taskId "${flow.id}" to follow it.`] }),
});

/** Every item of an operation, paged past one page so a large bulk run is reported in full. */
export const allOperationItems = (principal: Principal, id: string): OperationItemView[] => {
	const items: OperationItemView[] = [];
	let page = core.operations.items(principal, id, { limit: 1000 });
	items.push(...page.items);
	while (page.hasMore) {
		page = core.operations.items(principal, id, { after: page.cursor, limit: 1000 });
		items.push(...page.items);
	}
	return items;
};

/** Wrap a finished operation as a compact tool result agents can act on. */
export const operationResult = (principal: Principal, operation: OperationView) => {
	const items = allOperationItems(principal, operation.id);
	const by = (status: string) => items.filter((item) => item.status === status);
	return {
		operationId: operation.id,
		status: operation.status,
		succeeded: by('succeeded').map((item) => item.label),
		skipped: by('skipped').map((item) => ({ project: item.label, reason: item.reason })),
		failed: by('failed').map((item) => ({ project: item.label, error: item.error })),
		...(isTerminalOperation(operation.status)
			? {}
			: { nextSteps: [`Still running. Call get_operation with id "${operation.id}" to follow it.`] }),
	};
};