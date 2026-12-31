import { createHmac, timingSafeEqual } from 'node:crypto';
import {
	McpServer,
	isInputRequiredResult,
	type AuthInfo,
	type ScopeChallengeHandler,
	type StandardSchemaWithJSON,
	type ToolAnnotations,
	type ToolCallback,
} from '@modelcontextprotocol/server';
import * as z from 'zod';
import { type FeatureName, type Permission, type Principal } from '@yoal/contracts';
import { featureEnabled } from '@yoal/core';
import { authSecret } from '../config';
import { core } from '../core';
import { principalFromMcp } from '../principal';
import type { McpToolset } from './toolsets';

/**
 * The MCP tool registry (DESIGN §6.3, D11, D29, D35): the shared types, the registrar that audits
 * every call, the scope-challenge helpers, the result wrapper and the confirmation states every
 * domain module in this folder uses.
 *
 * Every tool calls the service layer — never the database — so permissions and behaviour match
 * the dashboard, REST API and CLI. Scopes are RBAC permissions; a token missing one gets a
 * `403 insufficient_scope` challenge so the client re-authorizes and the user explicitly grants it.
 */

export type PrincipalResult = Principal;

/** `assistant` runs the same tools behind the dashboard chat, where the UI owns confirmation. */
export type YoalToolEra = 'legacy' | 'modern' | 'assistant';

/** A registered Yoal tool, captured for the in-dashboard assistant (docs/ASSISTANT.md). */
export interface YoalToolDefinition {
	name: string;
	config: Record<string, unknown> & {
		title?: string;
		description?: string;
		inputSchema?: z.ZodType;
		annotations?: {
			readOnlyHint?: boolean;
			destructiveHint?: boolean;
			idempotentHint?: boolean;
		};
	};
	/** Permissions the tool needs. Absent means "no extra grant" (whoami, docs, request_access). */
	permissions?: readonly Permission[];
	/** The named toolset the tool belongs to (./toolsets.ts, D352). */
	toolset?: McpToolset;
	handler: (...args: unknown[]) => unknown;
}

/**
 * The write tool → permission map that the assistant used to filter with (IAM.md §9.3, §12).
 * It stays as a fallback for tools whose `scopeChallenge` is decided from the call's arguments:
 * a tool still lists when its base grant is empty, and this map hides the common writes.
 */
export const TOOL_PERMISSIONS: Record<string, Permission> = {
	create_project: 'project:create',
	update_project: 'project:update',
	delete_project: 'project:delete',
	delete_projects: 'project:delete',
	restore_projects: 'project:update',
	// Blueprints (plan 11): each step re-checks its own permission; this hides the tool from viewers.
	apply_stack: 'project:update',
	deploy_site: 'deployment:create',
	deploy_files: 'deployment:create',
	create_upload: 'deployment:create',
	finalize_upload: 'deployment:create',
	deploy_to_environment: 'deployment:create',
	promote_deployment: 'deployment:promote',
	rollback: 'deployment:rollback',
	cancel_build: 'build:cancel',
	create_environment: 'project:update',
	update_environment: 'project:update',
	delete_environment: 'project:update',
	add_domain: 'domain:create',
	remove_domain: 'domain:delete',
	set_workload: 'project:update',
	scale_project: 'project:update',
	set_autoscaling: 'project:update',
	set_access: 'project:update',
	create_share_link: 'shareLink:create',
	revoke_share_link: 'shareLink:revoke',
	revoke_site_session: 'shareLink:revoke',
	sign_out_all_visitors: 'project:update',
	create_database: 'database:create',
	attach_database: 'database:update',
	detach_database: 'database:update',
	delete_database: 'database:delete',
	create_database_credential: 'database:credentials',
	rotate_database_credential: 'database:credentials',
	revoke_database_credential: 'database:credentials',
	create_volume: 'project:update',
	attach_volume: 'project:update',
	detach_volume: 'project:update',
	create_storage: 'storage:create',
	create_bucket: 'storage:update',
	get_bucket_config: 'storage:read',
	update_app_errors: 'project:update',
	update_bucket_config: 'storage:update',
	attach_storage: 'storage:update',
	detach_storage: 'storage:update',
	delete_storage: 'storage:delete',
	create_storage_key: 'storage:update',
	revoke_storage_key: 'storage:update',
	create_email_domain: 'email:update',
	send_email: 'email:send',
	remove_email_suppression: 'email:update',
	add_email_address: 'email:update',
	remove_email_address: 'email:update',
	set_email_receiving: 'email:update',
	create_email_route: 'email:update',
	update_email_route: 'email:update',
	delete_email_route: 'email:update',
	mark_received_emails: 'email:inbox',
	// Queue and function tools (D124); peek is a read but needs broker:update (bodies are data).
	create_queue: 'broker:update',
	send_queue_message: 'broker:update',
	peek_queue_messages: 'broker:update',
	redrive_queue: 'broker:update',
	// Managed Kubernetes (docs/KUBERNETES.md §11): lifecycle only; no token or kubeconfig (D58).
	create_k8s_cluster: 'kubernetes:create',
	update_k8s_cluster: 'kubernetes:update',
	delete_k8s_cluster: 'kubernetes:delete',
	add_k8s_route: 'kubernetes:update',
	attach_to_k8s_cluster: 'kubernetes:update',
	backup_k8s_cluster: 'kubernetes:update',
	restore_k8s_backup: 'kubernetes:create',
	// Configs from plain language (§18): a real apply runs as the caller, after a confirmation.
	apply_k8s_config: 'kubernetes:edit',
	invoke_function: 'deployment:create',
	run_function_cron: 'deployment:create',
	// Jobs (plan 09): definitions are project config, runs are deploys of a kind.
	create_job: 'project:update',
	update_job: 'project:update',
	pause_job: 'project:update',
	delete_job: 'project:update',
	run_job: 'deployment:create',
	run_command: 'deployment:create',
	cancel_job_run: 'deployment:create',
	// Dashboards (D101) are an org resource behind metrics:read; there is no separate write scope.
	create_dashboard: 'metrics:read',
	add_dashboard_panels: 'metrics:read',
	update_dashboard_panel: 'metrics:read',
	remove_dashboard_panels: 'metrics:read',
	update_dashboard: 'metrics:read',
	delete_dashboard: 'metrics:read',
	// Alert rules (docs/ALERTS.md): the service further limits writes to owners/admins, silences to deployers.
	create_alert_rule: 'metrics:read',
	update_alert_rule: 'metrics:read',
	delete_alert_rule: 'metrics:read',
	silence_alerts: 'metrics:read',
	remove_alert_silence: 'metrics:read',
	acknowledge_alert: 'metrics:read',
	// SLOs (HA-PLAN W15) are project config; their burn alerts page like alert rules.
	set_slo: 'project:update',
	delete_slo: 'project:update',
	// Log drains (DESIGN §8): the service further limits writes to owners and admins.
	create_log_drain: 'logs:read',
	test_log_drain: 'logs:read',
	delete_log_drain: 'logs:read',
	// Pipelines (docs/PIPELINES.md §8): a dispatch or re-run runs a workflow with the repository's secrets.
	dispatch_workflow: 'build:create',
	rerun_pipeline_run: 'build:create',
	cancel_pipeline_run: 'build:cancel',
	// IAM writes (IAM.md §9.3): a token without the permission is not offered the tool at all.
	create_service_account: 'serviceAccount:create',
	// Project secrets (D350): a value replaced in place needs secret:update instead, decided per call.
	set_secret: 'secret:create',
	delete_secret: 'secret:delete',
	bind_role: 'iam:manage-bindings',
	unbind_role: 'iam:manage-bindings',
};

/**
 * `registerTool` for a tool that is only offered while a platform feature flag is on
 * (`feature: 'EMAIL'`); `buildServer`'s `tool` skips it entirely when the flag is off.
 */
export type FeatureGatedTool = <
	OutputArgs extends StandardSchemaWithJSON,
	InputArgs extends StandardSchemaWithJSON | undefined = undefined,
>(
	name: string,
	config: {
		title?: string;
		description?: string;
		inputSchema?: InputArgs;
		outputSchema?: OutputArgs;
		annotations?: ToolAnnotations;
		scopeChallenge?: ScopeChallengeHandler;
		_meta?: Record<string, unknown>;
		feature: FeatureName;
	},
	cb: ToolCallback<InputArgs>,
) => unknown;

export function principalFor(authInfo: AuthInfo | undefined): PrincipalResult {
	const principal = principalFromMcp(authInfo, new Request('https://mcp.local/mcp'));
	if (!principal) throw new Error('Unauthenticated MCP request');
	return principal;
}

/** A scope challenge that also names the grants the tool needs, for `tools/list` filtering. */
export type ToolScopeChallenge = ScopeChallengeHandler & { permissions?: readonly Permission[] };

/**
 * Ask the client to step up its grant when the token lacks a permission the tool needs.
 * The challenge lists the *complete* scope set (existing + required) per RFC 6750. The declared
 * permissions let `visibleTools` hide a tool whose grant the principal does not hold (IAM.md §12).
 */
export const requires = (...needed: Permission[]): ToolScopeChallenge => {
	const challenge: ToolScopeChallenge = ({ authInfo }) => {
		const granted = new Set(authInfo?.scopes ?? []);
		const missing = needed.filter((permission) => !granted.has(permission));
		if (missing.length === 0) return undefined;
		return {
			scopes: [...new Set([...granted, ...missing])] as [string, ...string[]],
			errorDescription: `This tool needs ${missing.join(', ')}. Re-authorize to grant it.`,
		};
	};
	challenge.permissions = needed;
	return challenge;
};

/** `requires` plus permissions that depend on the call's arguments (e.g. attaching on create). */
export const requiresWith =
	(base: Permission[], extra: (args: Record<string, unknown>) => Permission[]): ToolScopeChallenge => {
		const challenge: ToolScopeChallenge = (context) => {
			const args = (context.request.params as { arguments?: unknown } | undefined)?.arguments;
			const record = args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
			return requires(...base, ...extra(record))(context);
		};
		challenge.permissions = base;
		return challenge;
	};

export const text = (value: unknown) => ({
	content: [
		{
			type: 'text' as const,
			text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
		},
	],
});

export async function run(handler: () => Promise<unknown> | unknown) {
	try {
		return text(await handler());
	} catch (error) {
		const message = (error as { message?: string }).message ?? String(error);
		const suggestions = (error as { suggestions?: string[] }).suggestions;
		return {
			isError: true,
			...text(suggestions?.length ? `${message}\n\nTry: ${suggestions.join(', ')}` : message),
		};
	}
}

// --- audit ------------------------------------------------------------------

/** Results the user declined in a confirmation prompt; audited as such rather than as success. */
export const declined = new WeakSet<object>();

/**
 * Arguments that carry a write-only value (D350). The audit entry records that one was given,
 * never what it was: core's own redaction only catches keys that look secret (`password`, `token`…),
 * and `set_secret`'s value arrives as plain `value`.
 */
export const WRITE_ONLY_ARGS: Readonly<Record<string, readonly string[]>> = {
	set_secret: ['value'],
};

/** Inline file contents can be megabytes: keep paths and sizes, never bodies, in the audit log. Message and request bodies likewise. */
export function summarizeArgs(input: unknown, tool?: string): unknown {
	if (!input || typeof input !== 'object') return input;
	const out: Record<string, unknown> = { ...(input as Record<string, unknown>) };
	for (const key of (tool ? WRITE_ONLY_ARGS[tool] : undefined) ?? []) if (key in out) out[key] = '[redacted]';
	// Queue messages and test requests (D124): sizes and header names only, as core's own audit.
	if (typeof out.body === 'string') out.body = { bytes: out.body.length };
	if (out.headers && typeof out.headers === 'object' && !Array.isArray(out.headers))
		out.headers = Object.keys(out.headers as Record<string, unknown>);
	if (Array.isArray(out.files)) {
		const files = out.files as Array<{ path?: unknown; content?: unknown }>;
		out.files = {
			count: files.length,
			bytes: files.reduce((sum, file) => sum + (typeof file?.content === 'string' ? file.content.length : 0), 0),
			paths: files.slice(0, 20).map((file) => file?.path),
		};
	}
	return out;
}

export function resultError(result: unknown): string | undefined {
	const value = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
	if (!value?.isError) return undefined;
	return value.content?.find((part) => part.type === 'text')?.text?.slice(0, 500) ?? 'error';
}

/** Every MCP tool call lands in the audit log: user, client, tool, args and result (DESIGN §6.3). */
export function auditTool(
	principal: Principal,
	tool: string,
	input: unknown,
	error?: string,
	prefix: 'mcp' | 'assistant' = 'mcp',
): void {
	try {
		const project = (input as { project?: unknown; name?: unknown } | undefined)?.project;
		core.audit.record({
			principal,
			action: `${prefix}.${tool}`,
			resource: prefix === 'assistant' ? 'assistant' : 'mcp',
			resourceId: typeof project === 'string' ? project : undefined,
			args: summarizeArgs(input, tool),
			result: error ? 'error' : 'ok',
			error,
		});
	} catch (auditError) {
		console.error('[mcp] audit failed:', auditError);
	}
}

// --- confirmations ------------------------------------------------------------

export const CONFIRM_TTL_MS = 10 * 60_000;

export function confirmationMac(payload: string): string {
	return createHmac('sha256', authSecret).update(`yoal-mcp-confirm:${payload}`).digest('base64url');
}

/** The client a confirmation belongs to: an OAuth client, or the API key it connected with. */
const confirmationClient = (principal: Principal) => principal.clientId ?? principal.keyId ?? '';

/**
 * Server-minted `requestState` for a confirmation prompt (MCP multi-round-trip). It binds the
 * answer to this user, client, tool and target, so a client can't skip the prompt by pre-filling
 * `inputResponses` on the first call: an answer only counts with a state we issued.
 */
export function mintConfirmation(principal: Principal, tool: string, target: string): string {
	const payload = Buffer.from(
		JSON.stringify({ t: tool, r: target, u: principal.userId, c: confirmationClient(principal), e: Date.now() + CONFIRM_TTL_MS }),
	).toString('base64url');
	return `${payload}.${confirmationMac(payload)}`;
}

export function verifyConfirmation(state: unknown, principal: Principal, tool: string, target: string): boolean {
	if (typeof state !== 'string') return false;
	const [payload, mac] = state.split('.');
	if (!payload || !mac) return false;
	const expected = Buffer.from(confirmationMac(payload));
	const given = Buffer.from(mac);
	if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
	try {
		const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
		return (
			claims.t === tool &&
			claims.r === target &&
			claims.u === principal.userId &&
			claims.c === confirmationClient(principal) &&
			typeof claims.e === 'number' &&
			claims.e > Date.now()
		);
	} catch {
		return false;
	}
}

/** The target a confirmation state names, before verification (verify it with `verifyConfirmation`). */
export function confirmationTarget(state: unknown): string | undefined {
	if (typeof state !== 'string') return undefined;
	try {
		const claims = JSON.parse(Buffer.from(state.split('.')[0] ?? '', 'base64url').toString('utf8')) as { r?: unknown };
		return typeof claims.r === 'string' ? claims.r : undefined;
	} catch {
		return undefined;
	}
}

/** What a domain module needs to register its tools (one closure per MCP request or catalog build). */
export interface McpToolContext {
	/** `server.registerTool` with auditing, scope challenges and feature/visibility gating. */
	tool: McpServer['registerTool'] & FeatureGatedTool;
	/** The caller every handler acts as. */
	principal: Principal;
	/** How confirmations are handled: elicitation (modern), refused (legacy) or by the chat UI (assistant). */
	era: YoalToolEra;
	/** The server, for resources; the catalog build captures tools without one. */
	server: McpServer;
}

/**
 * `server.registerTool` with auditing of every call, including scope denials. A tool whose config
 * names a `feature` is not offered at all while that platform flag is off.
 */
export function toolRegistrar(
	server: McpServer,
	principal: Principal,
	options: {
		/** Capture definitions here instead of serving them (the assistant's catalog). */
		sink?: YoalToolDefinition[];
		auditPrefix: 'mcp' | 'assistant';
		/** Names `tools/list` may expose; absent means register every tool. */
		visible?: ReadonlySet<string>;
		/** Toolsets the client asked for with `?toolsets=`; absent means all of them (D352). */
		toolsets?: ReadonlySet<McpToolset>;
	},
): (toolset: McpToolset) => McpToolContext['tool'] {
	const { sink, auditPrefix, visible, toolsets } = options;
	return (toolset) => ((name: string, rawConfig: Record<string, unknown>, callback: (...args: unknown[]) => unknown) => {
		const { feature, ...config } = rawConfig as Record<string, unknown> & { feature?: FeatureName };
		if (feature && !featureEnabled(core.ctx.config, feature)) return {};
		// A client that named toolsets sees only those (and `core`); grants still apply below.
		if (toolsets && toolset !== 'core' && !toolsets.has(toolset)) return {};
		// `visible` is set for a real tools/list: a tool whose grant the principal lacks is not
		// registered at all, so a client never sees an action it could only get a 403 for.
		if (visible && !visible.has(name)) return {};
		const challenge = config.scopeChallenge as ToolScopeChallenge | undefined;
		const fallback = TOOL_PERMISSIONS[name];
		const permissions: readonly Permission[] =
			challenge?.permissions && challenge.permissions.length > 0
				? challenge.permissions
				: fallback
					? [fallback]
					: [];
		const scopeChallenge: ScopeChallengeHandler | undefined = challenge
			? async (context) => {
					const result = await challenge(context);
					if (result)
						auditTool(
							principal,
							name,
							(context.request.params as { arguments?: unknown } | undefined)?.arguments,
							`insufficient_scope: ${result.errorDescription ?? 'missing scope'}`,
							auditPrefix,
						);
					return result;
				}
			: undefined;
		const handler = (async (...args: unknown[]) => {
			const input = config.inputSchema ? args[0] : undefined;
			try {
				const result = await callback(...args);
				// A pending confirmation is audited when the follow-up call completes.
				if (isInputRequiredResult(result)) return result;
				auditTool(
					principal,
					name,
					input,
					resultError(result) ?? (declined.has(result as object) ? 'declined by the user' : undefined),
					auditPrefix,
				);
				return result;
			} catch (error) {
				auditTool(principal, name, input, (error as Error).message ?? String(error), auditPrefix);
				throw error;
			}
		}) as never;
		if (sink) {
			sink.push({
				name,
				config: { ...config, scopeChallenge },
				handler,
				...(permissions.length > 0 ? { permissions } : {}),
				toolset,
			});
			return {};
		}
		return server.registerTool(name, { ...config, scopeChallenge } as never, handler);
	}) as unknown as McpServer['registerTool'] & FeatureGatedTool;
}
