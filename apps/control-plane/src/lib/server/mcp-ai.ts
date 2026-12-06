import * as z from 'zod';
import type { Permission, Principal } from '@yoal/contracts';
import { core } from './core';

/**
 * AI tools for MCP agents (docs/AI.md §11.6, AI25, Phase N5).
 *
 * Exposes read tools and dedicated-server lifecycle only: listing models, listing/inspecting/
 * creating/restarting/attaching/detaching dedicated servers, listing aliases, and reading usage.
 *
 * Deliberately NEVER exposed over MCP (AI25):
 *  - `yoal_ai_` key creation or revocation
 *  - BYOK external provider API keys or provider connections
 *  - public direct access exposure (`aiServer:expose`, step-up human action)
 *  - platform catalogue licence acceptance
 *  - node placement overrides or destructive server purges
 */

export interface AiToolSpec {
	name: string;
	config: {
		title: string;
		description: string;
		inputSchema: z.ZodObject;
		annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint?: boolean };
	};
	permissions: Permission[];
	handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export function aiTools(principal: Principal): AiToolSpec[] {
	return [
		{
			name: 'list_ai_models',
			config: {
				title: 'List AI models',
				description:
					'List enabled platform AI models and organisation-private models available to deploy as servers. Read-only.',
				inputSchema: z.object({}),
				annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['aiModel:read'],
			handler: () => ({ models: core.ai.listModels(principal) }),
		},
		{
			name: 'list_ai_servers',
			config: {
				title: 'List AI servers',
				description:
					'List dedicated AI model servers in the organisation and shared platform models enabled for this org. Read-only.',
				inputSchema: z.object({}),
				annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['aiServer:read'],
			handler: () => ({
				servers: core.ai.listServers(principal),
				shared: core.ai.gateway.listSharedModels(principal),
			}),
		},
		{
			name: 'get_ai_server',
			config: {
				title: 'Get AI server',
				description:
					'Show status, model, resource limits, idle mode and project attachments for one AI model server. Read-only.',
				inputSchema: z.object({
					server: z.string().min(1).max(100).describe('Server name or id (`ais_...`)'),
				}),
				annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['aiServer:read'],
			handler: ({ server }) => ({ server: core.ai.getServer(principal, String(server)) }),
		},
		{
			name: 'create_ai_server',
			config: {
				title: 'Create AI server',
				description:
					'Deploy a dedicated CPU AI model server from an enabled platform or org model. Placement is automatic; public exposure is never set via MCP.',
				inputSchema: z.object({
					name: z.string().min(2).max(40).describe('Server name (lowercase letters, digits, hyphens)'),
					model: z.string().min(1).max(120).describe('Enabled model name or id (`aim_...`)'),
					project: z.string().min(1).max(80).optional().describe('Optional project slug to attach immediately'),
					memoryMb: z.number().int().min(256).max(262_144).optional().describe('Memory reservation in MiB'),
					cpus: z.number().min(0.25).max(64).optional().describe('CPU cores'),
					idleMode: z.enum(['stop', 'always']).optional().describe('Idle mode: `stop` (scale-to-zero, default) or `always`'),
				}),
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			},
			permissions: ['aiServer:create'],
			handler: (args) => ({
				server: core.ai.createServer(principal, {
					name: String(args.name),
					model: String(args.model),
					...(args.project ? { project: String(args.project) } : {}),
					...(typeof args.memoryMb === 'number' ? { memoryMb: args.memoryMb } : {}),
					...(typeof args.cpus === 'number' ? { cpus: args.cpus } : {}),
					...(args.idleMode ? { idle: { mode: args.idleMode as 'stop' | 'always' } } : {}),
				}),
			}),
		},
		{
			name: 'restart_ai_server',
			config: {
				title: 'Restart AI server',
				description: 'Trigger a rolling restart of a dedicated AI model server.',
				inputSchema: z.object({
					server: z.string().min(1).max(100).describe('Server name or id (`ais_...`)'),
				}),
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['aiServer:update'],
			handler: ({ server }) => ({ server: core.ai.restartServer(principal, String(server)) }),
		},
		{
			name: 'attach_ai_server',
			config: {
				title: 'Attach AI server to project',
				description:
					'Attach a dedicated AI model server to a project for private loopback direct access (`YOAL_AI_<NAME>_URL`).',
				inputSchema: z.object({
					project: z.string().min(1).max(80).describe('Project slug'),
					server: z.string().min(1).max(100).describe('AI server name'),
					envPrefix: z.string().min(1).max(40).optional().describe('Optional uppercase env var prefix'),
				}),
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['aiServer:update', 'project:update'],
			handler: ({ project, server, envPrefix }) => {
				const projRow = core.projects.requireRow(principal, String(project));
				return core.ai.attach(principal, projRow, {
					server: String(server),
					...(envPrefix ? { envPrefix: String(envPrefix) } : {}),
				});
			},
		},
		{
			name: 'detach_ai_server',
			config: {
				title: 'Detach AI server from project',
				description: 'Detach a dedicated AI model server from a project.',
				inputSchema: z.object({
					project: z.string().min(1).max(80).describe('Project slug'),
					server: z.string().min(1).max(100).describe('AI server name'),
				}),
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['aiServer:update', 'project:update'],
			handler: ({ project, server }) => {
				const projRow = core.projects.requireRow(principal, String(project));
				core.ai.detach(principal, projRow, String(server));
				return { ok: true };
			},
		},
		{
			name: 'list_ai_aliases',
			config: {
				title: 'List AI aliases',
				description: 'List configured AI routing aliases and their ordered fallback target chains. Read-only.',
				inputSchema: z.object({}),
				annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['ai:read'],
			handler: () => ({ aliases: core.ai.providers.listAliases(principal) }),
		},
		{
			name: 'get_ai_usage',
			config: {
				title: 'Get AI usage',
				description: 'Show hourly AI gateway token, image, page and audio usage for the organisation. Read-only.',
				inputSchema: z.object({
					route: z.string().max(160).optional().describe('Optional route name filter (e.g. `yoal/nsfw`)'),
				}),
				annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			},
			permissions: ['ai:read'],
			handler: ({ route }) => ({
				usage: core.ai.gateway.queryUsage(principal, route ? { route: String(route) } : {}),
			}),
		},
	];
}
