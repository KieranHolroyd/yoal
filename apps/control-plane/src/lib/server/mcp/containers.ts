import * as z from 'zod';
import { consoleJson } from '../container-console';
import { containerConsoleDeps } from '../container-console-deps';
import { requires, run, type McpToolContext } from './registry';

/** Container console, read-only (D127). */
export function registerContainerTools({ tool, principal }: McpToolContext): void {
	// --- container console (D127): read-only over MCP. No shell: an agent could run something
	// irreversible, so command execution stays with people (dashboard, `yoal container shell`).
	const replicaInput = z
		.number()
		.int()
		.min(0)
		.optional()
		.describe('Replica index for a multi-copy workload; omit for the first.');

	tool(
		'inspect_container',
		{
			title: 'Inspect container',
			description:
				'Live state of a container project on its node: status, restarts, last exit code, OOM kills, image and digest, entrypoint and command, ' +
				'environment variable names (never values), ports, networks, mounts, sandbox flags, resource counters and the processes running inside. ' +
				'`stats` holds raw counters (CPU microseconds, bytes); call twice a few seconds apart and divide the difference by the time between `sampledAt` values for rates.',
			inputSchema: z.object({ project: z.string(), replica: replicaInput }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('container:inspect'),
			feature: 'CONTAINER_CONSOLE'
		},
		async (input) =>
			run(() =>
				consoleJson(containerConsoleDeps, principal, input.project, 'inspect', { replica: input.replica })
			)
	);

	tool(
		'list_container_files',
		{
			title: 'List container files',
			description:
				"One directory of a running container's filesystem (the image's root plus its volumes), symlinks resolved inside the container. " +
				'Secret files and tmpfs mounts such as /tmp are refused. At most 2,000 entries (`truncated` says when there were more).',
			inputSchema: z.object({
				project: z.string(),
				path: z.string().max(4096).optional().describe('Absolute path inside the container; default "/".'),
				replica: replicaInput
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('container:files'),
			feature: 'CONTAINER_CONSOLE'
		},
		async (input) =>
			run(() =>
				consoleJson(containerConsoleDeps, principal, input.project, 'files', {
					path: input.path ?? '/',
					replica: input.replica
				})
			)
	);

	tool(
		'read_container_file',
		{
			title: 'Read container file',
			description:
				'A text file from a running container, up to 1 MiB. Binary or larger files come back with `content: null` and a `reason`; ' +
				'download them from the dashboard or with `yoal container cp`. Reads are audited.',
			inputSchema: z.object({ project: z.string(), path: z.string().min(1).max(4096), replica: replicaInput }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('container:files'),
			feature: 'CONTAINER_CONSOLE'
		},
		async (input) =>
			run(() =>
				consoleJson(containerConsoleDeps, principal, input.project, 'files/preview', {
					path: input.path,
					replica: input.replica
				})
			)
	);

	tool(
		'restart_container',
		{
			title: 'Restart container',
			description:
				'Restart every replica of a container project from the same image and configuration, through desired state. ' +
				'Requests fail for the few seconds it takes to come back. Follow with inspect_container and get_logs.',
			inputSchema: z.object({ project: z.string() }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('project:update'),
			feature: 'CONTAINER_CONSOLE'
		},
		async (input) => run(() => consoleJson(containerConsoleDeps, principal, input.project, 'restart'))
	);
}
