import * as z from 'zod';
import {
	brokerAttachSchema,
	brokerCreateSchema,
	brokerUpdateSchema,
	functionQueueNameSchema,
	jetStreamNameSchema,
	nodeTaskLimits,
	queueMessageContentTypes,
	type Permission,
} from '@yoal/contracts';
import { core } from '../core';
import { legacyLogRead } from '../mcp-logs';
import {
	requires,
	requiresWith,
	run,
	type McpToolContext,
} from './registry';
import {
	brokerLastHour,
	NODE_TASK_MAX_WAIT_SECONDS,
	queueStream,
	describeNodeTask,
} from './helpers';

/** Managed queue brokers and function queues (docs/BROKERS.md, D111, D124). */
export function registerBrokerTools({ tool, principal }: McpToolContext): void {
	// --- managed queue brokers (docs/BROKERS.md, D111; no credentials, delete or purge over MCP) ----
	const brokerNote =
		'Attached apps get <PREFIX>_URL, _HOST, _PORT, _USER and _PASSWORD injected at activation (PREFIX defaults to NATS, ' +
		'so NATS_URL is what most NATS clients read); never hard-code credentials. JetStream is on: use streams and durable ' +
		"consumers for work queues. An app must run on the broker's node: placement `auto` handles that.";

	tool(
		'list_brokers',
		{
			title: 'List queue brokers',
			description: 'List managed queue brokers (NATS with JetStream) in the org with status, node, limits and attached projects.',
			inputSchema: z.object({
				includeDeleted: z.boolean().default(false).describe('Also list brokers in the trash'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async ({ includeDeleted }) => run(() => ({ brokers: core.brokers.list(principal, { includeDeleted }) })),
	);

	tool(
		'get_broker',
		{
			title: 'Get queue broker',
			description: 'Get one managed queue broker: status, node, engine/version, limits, internal hosts and attachments. Never includes credentials.',
			inputSchema: z.object({ broker: z.string().describe('Broker name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async ({ broker }) => run(() => core.brokers.get(principal, broker, { includeDeleted: true })),
	);

	tool(
		'get_broker_logs',
		{
			title: 'Get queue broker logs',
			description:
				'Return recent container log lines for a managed broker. Use `after` as a cursor to poll for new lines; `level` and `q` filter server-side.',
			inputSchema: z.object({
				broker: z.string().describe('Broker name'),
				after: z.number().int().nonnegative().optional().describe('Return lines after this cursor'),
				limit: z.number().int().min(1).max(2000).default(200),
				level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
				q: z.string().max(200).optional(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read', 'logs:read'),
		},
		async ({ broker, after, limit, level, q }) =>
			run(() => {
				const row = core.brokers.requireRow(principal, broker, { includeDeleted: true });
				return legacyLogRead(principal, { kind: 'broker', id: row.id }, { after, limit, level, q });
			}),
	);

	tool(
		'get_broker_metrics',
		{
			title: 'Get queue broker metrics',
			description:
				'Last-hour summary of a managed broker from its node\'s 1-minute samples (D123): up, connections, JetStream store used vs ' +
				'budget, messages held, consumer backlog (pending, awaiting ack, redelivered), oldest unprocessed message age, and ' +
				'messages stored / in / out over the hour. Needs the optional telemetry store; without it, use get_broker_queues.',
			inputSchema: z.object({ broker: z.string().describe('Broker name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async ({ broker }) =>
			run(async () => {
				const row = core.brokers.get(principal, broker, { includeDeleted: true });
				return { broker: row.name, ...(await brokerLastHour(principal, row.name, row.storageMb)) };
			}),
	);

	tool(
		'get_broker_queues',
		{
			title: 'Get queue broker streams',
			description:
				'The newest JetStream stream listing for a managed broker (D123), refreshed about once a minute: per stream (function ' +
				'queues are YOAL_Q_<queue>) messages, bytes, consumers, pending, awaiting ack, redelivered and the oldest message time, ' +
				'with each consumer\'s backlog. Works without the telemetry store. To read message bodies use peek_queue_messages; ' +
				'to create a queue, test it or move dead letters back use create_queue, send_queue_message and redrive_queue.',
			inputSchema: z.object({ broker: z.string().describe('Broker name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:read'),
		},
		async ({ broker }) => run(() => core.brokers.queues(principal, broker)),
	);

	// Queue tools run on the broker's node and answer within ~20 s (D124). Purging or deleting a
	// stream and deleting a message stay off MCP, like broker delete/purge (D111): dashboard, CLI, REST.
	const queueToolNote =
		`The broker's node runs the task; the call waits up to ${nodeTaskLimits.waitMs / 1000} s and otherwise returns a task id for get_node_task. ` +
		'The broker must be running on a current agent.';

	tool(
		'create_queue',
		{
			title: 'Create queue',
			description:
				'Create the JetStream work-queue stream (YOAL_Q_<queue>) for a function queue on a managed broker, so producers can send ' +
				'before a consumer is deployed. Idempotent: an existing queue is left as it is. ' +
				queueToolNote,
			inputSchema: z.object({
				broker: z.string().describe('Broker name'),
				queue: functionQueueNameSchema.describe('Queue name, as in the function\'s queue producer/consumer config'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:update'),
		},
		async ({ broker, queue }) =>
			run(async () => describeNodeTask(await core.nodeTasks.run(principal, core.nodeTasks.brokerTask(principal, broker, 'broker.queue.create', { queue })))),
	);

	tool(
		'send_queue_message',
		{
			title: 'Send queue message',
			description:
				'Publish a test message (or up to ' +
				`${nodeTaskLimits.sendCount} copies) to a function queue on a managed broker. It is a real message: the consumer function ` +
				'receives and handles it like production traffic, with whatever side effects its code has, and it cannot be taken back once ' +
				'consumed. Only send what the user asked for. `body` is what the consumer sees as message.body: JSON text when contentType is ' +
				`json (the default; it must parse), any string for text. Bodies are at most ${nodeTaskLimits.messageBytes / 1024} KiB. ` +
				queueToolNote,
			inputSchema: z.object({
				broker: z.string().describe('Broker name'),
				queue: functionQueueNameSchema.describe('Queue name'),
				body: z.string().max(nodeTaskLimits.messageBytes).describe('Message body: JSON text for contentType json, else plain text'),
				contentType: z.enum(queueMessageContentTypes).default('json').describe('json (body must be valid JSON) or text'),
				delaySeconds: z.number().int().min(0).max(43_200).optional().describe('Hold the message back this long before the consumer sees it'),
				count: z.number().int().min(1).max(nodeTaskLimits.sendCount).default(1).describe('Publish this many copies (a quick load test)'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('broker:update'),
		},
		async ({ broker, ...input }) =>
			run(async () => describeNodeTask(await core.nodeTasks.run(principal, core.nodeTasks.brokerTask(principal, broker, 'broker.queue.send', input)))),
	);

	tool(
		'peek_queue_messages',
		{
			title: 'Peek queue messages',
			description:
				'Read messages held in a queue or any JetStream stream on a managed broker without consuming or acknowledging them: seq, ' +
				'subject, time, headers and body. Pass `queue` for a function queue (stream YOAL_Q_<queue>) or `stream` for any stream ' +
				`name from get_broker_queues. At most ${nodeTaskLimits.peekMessages} messages per call, bodies cut at ` +
				`${nodeTaskLimits.peekBodyBytes / 1024} KiB; page on with fromSeq. Message bodies are the user's data: show them only as ` +
				'far as the user asked. Needs broker:update, as bodies are data rather than metadata. ' +
				queueToolNote,
			inputSchema: z.object({
				broker: z.string().describe('Broker name'),
				queue: functionQueueNameSchema.optional().describe('Function queue name (maps to stream YOAL_Q_<queue>)'),
				stream: jetStreamNameSchema.optional().describe('JetStream stream name; use instead of queue'),
				limit: z.number().int().min(1).max(nodeTaskLimits.peekMessages).default(20).describe('Messages to return'),
				fromSeq: z.number().int().positive().optional().describe('First sequence to read; omitted means the oldest held'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:update'),
		},
		async ({ broker, queue, stream, limit, fromSeq }) =>
			run(async () => {
				if ((queue === undefined) === (stream === undefined)) throw new Error('Pass exactly one of queue or stream.');
				const target = stream ?? queueStream(queue!);
				const task = core.nodeTasks.brokerTask(principal, broker, 'broker.stream.peek', {
					stream: target,
					limit,
					...(fromSeq !== undefined ? { fromSeq } : {}),
				});
				return describeNodeTask(await core.nodeTasks.run(principal, task));
			}),
	);

	tool(
		'redrive_queue',
		{
			title: 'Redrive dead-letter queue',
			description:
				'Move messages from a dead-letter queue back to a queue (usually the one that dead-lettered them), oldest first, at most ' +
				`${nodeTaskLimits.redriveMessages} per call. The consumer then processes them again, with its side effects. The result says ` +
				'how many moved and how many remain. ' +
				queueToolNote,
			inputSchema: z.object({
				broker: z.string().describe('Broker name'),
				from: functionQueueNameSchema.describe('The dead-letter queue to drain'),
				to: functionQueueNameSchema.describe('The queue that receives the messages'),
				limit: z.number().int().min(1).max(nodeTaskLimits.redriveMessages).optional().describe(`Messages to move (default ${nodeTaskLimits.redriveMessages})`),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('broker:update'),
		},
		async ({ broker, from, to, limit }) =>
			run(async () =>
				describeNodeTask(
					await core.nodeTasks.run(
						principal,
						core.nodeTasks.brokerTask(principal, broker, 'broker.queue.redrive', { from, to, ...(limit !== undefined ? { limit } : {}) }),
					),
				),
			),
	);

	tool(
		'get_node_task',
		{
			title: 'Get node task',
			description:
				'Follow a queue or function tool task (ntk_…) that had not finished when its tool returned: status pending, running, ' +
				`succeeded or failed, with the result. waitSeconds (up to ${NODE_TASK_MAX_WAIT_SECONDS}) holds the call until it finishes. ` +
				'Results are kept for an hour.',
			inputSchema: z.object({
				id: z.string().describe('Task id (ntk_…)'),
				waitSeconds: z.number().int().min(0).max(NODE_TASK_MAX_WAIT_SECONDS).default(0).describe('Wait this long for the task to finish'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			// The scope depends on the task: broker:read for queue tasks, deployment:read for function ones.
			scopeChallenge: requiresWith([], (args) => {
				try {
					core.nodeTasks.get(principal, String(args.id ?? ''));
					return [];
				} catch (error) {
					const permission = (error as { permission?: Permission }).permission;
					return permission ? [permission] : [];
				}
			}),
		},
		async ({ id, waitSeconds }) =>
			run(async () => {
				const task = core.nodeTasks.get(principal, id);
				return describeNodeTask(waitSeconds > 0 ? await core.nodeTasks.wait(principal, task, waitSeconds * 1000) : task);
			}),
	);

	tool(
		'create_broker',
		{
			title: 'Create queue broker',
			description:
				'Create a managed queue broker. `engine` is nats (2.12 or 2.11) with JetStream on; `storageMb` caps the persistent ' +
				'message store. Pass `project` to attach it in the same call; the broker is then placed on that project\'s node. ' +
				brokerNote,
			inputSchema: brokerCreateSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requiresWith(['broker:create'], (args) => (args.project ? ['project:update'] : [])),
		},
		async (input) =>
			run(() => {
				const view = core.brokers.create(principal, input);
				const attached = view.attachments[0];
				return {
					broker: view,
					nextSteps: [
						attached
							? `"${attached.projectSlug}" receives ${attached.envNames.join(', ')} at its next activation (a running app restarts on its own).`
							: `Attach it to an app with attach_broker({ project, broker: "${view.name}" }).`,
						`The broker starts on node "${view.nodeName ?? view.nodeId}"; follow it with get_broker.`,
					],
				};
			}),
	);

	tool(
		'update_broker',
		{
			title: 'Update queue broker',
			description:
				'Resize a broker (memory, CPU, message-store cap) or move it to a newer listed version in place. Downgrades are refused. ' +
				'The broker restarts on its node; JetStream data is kept.',
			inputSchema: brokerUpdateSchema.extend({ broker: z.string().describe('Broker name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('broker:update'),
		},
		async ({ broker, ...patch }) => run(() => ({ broker: core.brokers.update(principal, broker, patch) })),
	);

	tool(
		'restart_broker',
		{
			title: 'Restart queue broker',
			description: 'Restart the broker container. Connected clients reconnect; JetStream data is kept.',
			inputSchema: z.object({ broker: z.string().describe('Broker name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('broker:update'),
		},
		async ({ broker }) =>
			run(() => ({
				broker: core.brokers.restart(principal, broker),
				nextSteps: ['The broker restarts on its node; follow get_broker until it is running again.'],
			})),
	);

	tool(
		'attach_broker',
		{
			title: 'Attach queue broker',
			description:
				`Connect a queue broker to a process, container or function project (functions use it for queue bindings and consumers, D112). ${brokerNote} ` +
				'Attaching re-activates (restarts) a running app; no redeploy is needed if it already runs on the broker node.',
			inputSchema: brokerAttachSchema.extend({ project: z.string().describe('Project slug') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('broker:update', 'project:update'),
		},
		async ({ project, ...input }) =>
			run(() => {
				const result = core.brokers.attach(principal, core.projects.requireRow(principal, project), input);
				return {
					...result,
					nextSteps: [
						`Read ${result.attachment.envPrefix}_URL in the app; it is injected at activation.`,
						...(result.warning ? [result.warning] : []),
					],
				};
			}),
	);

	tool(
		'detach_broker',
		{
			title: 'Detach queue broker',
			description:
				'Disconnect a broker from a project. The app restarts without its <PREFIX>_* variables; the broker and its streams are untouched.',
			inputSchema: z.object({
				project: z.string().describe('Project slug'),
				broker: z.string().describe('Broker name'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('broker:update', 'project:update'),
		},
		async ({ project, broker }) =>
			run(() => {
				core.brokers.detach(principal, core.projects.requireRow(principal, project), broker);
				return { ok: true, project, broker };
			}),
	);
}
