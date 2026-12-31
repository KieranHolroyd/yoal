import { createHash } from 'node:crypto';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { FEATURE_FLAG_NAMES, effectivePermissions, permissionMatches, type Permission, type Principal, type Restriction, type Role } from '@yoal/contracts';
import { core } from './core';
import { featureEnabled } from '@yoal/core';
import { pipelineTools } from './mcp-pipelines';
import { aiTools } from './mcp-ai';
import {
	TOOL_PERMISSIONS,
	principalFor,
	requires,
	run,
	toolRegistrar,
	type McpToolContext,
	type YoalToolDefinition,
	type YoalToolEra,
} from './mcp/registry';
import { registerAccountTools } from './mcp/account';
import { registerIamTools } from './mcp/iam';
import { registerDocsTools } from './mcp/docs';
import { registerProjectTools } from './mcp/projects';
import { registerBlueprintTools } from './mcp/blueprints';
import { registerDeploymentTools } from './mcp/deployments';
import { registerEnvironmentTools } from './mcp/environments';
import { registerWorkloadTools } from './mcp/workloads';
import { registerFunctionTools } from './mcp/functions';
import { registerJobTools } from './mcp/jobs';
import { registerCronTools } from './mcp/cron';
import { registerVolumeTools } from './mcp/volumes';
import { registerDatabaseTools } from './mcp/databases';
import { registerBackupTargetTools } from './mcp/backups';
import { registerDatabaseReplicaTools } from './mcp/database-replicas';
import { registerDatabaseCredentialTools } from './mcp/database-credentials';
import { registerBrokerTools } from './mcp/brokers';
import { registerKubernetesTools } from './mcp/kubernetes';
import { registerEventTools } from './mcp/events';
import { registerStorageTools } from './mcp/storage';
import { registerDomainTools } from './mcp/domains';
import { registerSiteAccessTools } from './mcp/site-access';
import { registerObservabilityTools } from './mcp/observability';
import { registerAlertTools } from './mcp/alerts';
import { registerSloTools } from './mcp/slos';
import { registerLogTools } from './mcp/logs';
import { registerContainerTools } from './mcp/containers';
import { registerImageTools } from './mcp/images';
import { registerLogDrainTools } from './mcp/log-drains';
import { registerFleetTools } from './mcp/fleet';
import { registerEmailTools } from './mcp/email';
import { registerReceivedEmailTools } from './mcp/email-received';
import { registerGuideResources } from './mcp/resources';
import { registerSecretTools } from './mcp/secrets';
import { registerDeployRuntimeTools } from './mcp/deploy-runtime';
import { toolsetsFromRequest, type McpToolset } from './mcp/toolsets';

/**
 * Yoal's MCP server (DESIGN §6.3, D11, D29, D35): the entry point. Each tool domain registers its
 * tools from its own module in ./mcp/ (projects, deployments, databases, storage, logs, iam,
 * fleet, …) through the audited registrar in ./mcp/registry; pipelines and AI tools are declared in
 * ./mcp-pipelines and ./mcp-ai. This file builds one server per request and decides which tools
 * `tools/list` exposes.
 */

export { TOOL_PERMISSIONS, type YoalToolDefinition, type YoalToolEra };

function buildServer(
	principal: Principal,
	era: YoalToolEra,
	sink?: YoalToolDefinition[],
	auditPrefix: 'mcp' | 'assistant' = 'mcp',
	/** Names `tools/list` may expose; absent means capture every tool (the catalog build). */
	visible?: ReadonlySet<string>,
	/** Toolsets the client asked for with `?toolsets=` (D352); absent means all of them. */
	toolsets?: ReadonlySet<McpToolset>,
) {
	// The assistant reuses the exact MCP definitions by capturing them instead of serving them.
	const server = sink
		? ({
				registerTool: (name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => {
					sink.push({ name, config, handler });
					return {};
				},
				registerResource: () => ({})
			} as unknown as McpServer)
		: new McpServer({ name: 'yoal', version: '0.1.0' });

	const toolFor = toolRegistrar(server, principal, { sink, auditPrefix, visible, toolsets });
	const tool = toolFor('core');

	// Every domain module registers into exactly one toolset (./mcp/toolsets.ts, D352).
	const domains: ReadonlyArray<readonly [McpToolset, (context: McpToolContext) => void]> = [
		['core', registerAccountTools],
		['iam', registerIamTools],
		['core', registerDocsTools],
		['projects', registerProjectTools],
		['projects', registerBlueprintTools],
		['deploy', registerDeploymentTools],
		['deploy', registerEnvironmentTools],
		['deploy', registerWorkloadTools],
		['deploy', registerFunctionTools],
		['deploy', registerJobTools],
		['deploy', registerCronTools],
		['deploy', registerSecretTools],
		['deploy', registerDeployRuntimeTools],
		['data', registerVolumeTools],
		['data', registerDatabaseTools],
		['data', registerBackupTargetTools],
		['data', registerDatabaseReplicaTools],
		['data', registerDatabaseCredentialTools],
		['data', registerBrokerTools],
		['kubernetes', registerKubernetesTools],
		['observe', registerEventTools],
		['data', registerStorageTools],
		['projects', registerDomainTools],
		['projects', registerSiteAccessTools],
		['observe', registerObservabilityTools],
		['observe', registerAlertTools],
		['observe', registerSloTools],
		['logs', registerLogTools],
		['deploy', registerContainerTools],
		['deploy', registerImageTools],
		['logs', registerLogDrainTools],
		['fleet', registerFleetTools],
		['email', registerEmailTools],
		['email', registerReceivedEmailTools],
	];
	for (const [toolset, register] of domains) register({ tool: toolFor(toolset), principal, era, server });
	registerGuideResources({ tool, principal, era, server });

	// --- pipelines (docs/PIPELINES.md §8): declared in ./mcp-pipelines --------------
	for (const spec of pipelineTools(principal))
		toolFor('pipelines')(spec.name, { ...spec.config, scopeChallenge: requires(...spec.permissions) } as never, (async (args: Record<string, unknown>) =>
			run(() => spec.handler(args))) as never);

	// --- AI (docs/AI.md §11.6, AI25): read & dedicated-server lifecycle only --------
	for (const spec of aiTools(principal))
		toolFor('ai')(spec.name, { ...spec.config, feature: 'AI', scopeChallenge: requires(...spec.permissions) } as never, (async (args: Record<string, unknown>) =>
			run(() => spec.handler(args))) as never);

	return server;
}

/**
 * The dashboard assistant's tool catalog: every MCP tool, captured from the same registration
 * code. Handlers audit as `assistant.<tool>` so the audit log distinguishes a chat action from a
 * remote MCP client. Destructive tools run directly here because the chat UI confirms them first.
 *
 * This is the *full* catalog (used by tests and by `visibleTools`); the assistant and MCP
 * `tools/list` expose only the subset the caller can actually use.
 */
export function yoalToolDefinitions(principal: Principal): YoalToolDefinition[] {
	const sink: YoalToolDefinition[] = [];
	buildServer(principal, 'assistant', sink, 'assistant');
	return sink;
}

/**
 * Permissions compiled for the principal (IAM.md §5.2). `principal.permissions` is the fallback
 * for a surface built before the engine is attached (and for the lightweight test doubles).
 *
 * A key or token shows only the tools inside its own limit. An OAuth client also sees the ones its
 * consent left out, because calling one asks the person for more access, which a key cannot do.
 */
function compiledPermissions(principal: Principal): ReadonlySet<Permission> {
	const iam = core.iam as unknown as
		| { compiledFor?: (value: Principal) => { index: ReadonlyMap<Permission, unknown>; restriction?: Restriction } }
		| undefined;
	if (iam && typeof iam.compiledFor === 'function') {
		try {
			const { index, restriction } = iam.compiledFor(principal);
			const limit = principal.clientId ? undefined : restriction?.permissions;
			return new Set([...index.keys()].filter((permission) => !limit || permissionMatches(limit, permission)));
		} catch {
			// Fall through to the credential's effective set rather than hiding every tool.
		}
	}
	return principal.permissions;
}

/** Whether one tool's required grants are all in `granted`; no declared permission means visible. */
function toolVisible(granted: ReadonlySet<Permission>, definition: YoalToolDefinition): boolean {
	const fallback = TOOL_PERMISSIONS[definition.name];
	const required =
		definition.permissions && definition.permissions.length > 0
			? definition.permissions
			: fallback
				? [fallback]
				: [];
	return required.every((permission) => granted.has(permission));
}

/**
 * Every tool the principal may use, read tools included (IAM.md §12). Shared by the MCP server
 * and the dashboard assistant so both surfaces offer the same actions.
 */
export function visibleTools(principal: Principal): YoalToolDefinition[] {
	const granted = compiledPermissions(principal);
	return catalogFor(principal).filter((definition) => toolVisible(granted, definition));
}

/**
 * The captured full catalog for one principal, memoised so a chat turn (and each confirmation)
 * does not rebuild ~260 tool registrations. The key is the whole principal plus the feature
 * flags, because the registration closures capture the principal and feature gates are read while
 * registering. Bounded like the other permission caches.
 */
const catalogCache = new Map<string, { at: number; definitions: YoalToolDefinition[] }>();
/** Few entries and a short life: a catalogue is large, and registration may read other settings. */
const CATALOG_CACHE_MAX = 16;
const CATALOG_CACHE_MS = 60_000;

function catalogFor(principal: Principal): YoalToolDefinition[] {
	const features = FEATURE_FLAG_NAMES.map((name) => (featureEnabled(core.ctx.config, name) ? '1' : '0')).join('');
	const key = `${features}|${JSON.stringify(principal, (_key, value: unknown) =>
		value instanceof Set ? [...(value as Set<unknown>)].map(String).sort() : value,
	)}`;
	const now = Date.now();
	const cached = catalogCache.get(key);
	if (cached && now - cached.at < CATALOG_CACHE_MS) return cached.definitions;
	const definitions = yoalToolDefinitions(principal);
	catalogCache.delete(key);
	if (catalogCache.size >= CATALOG_CACHE_MAX) {
		const oldest = catalogCache.keys().next().value;
		if (oldest !== undefined) catalogCache.delete(oldest);
	}
	catalogCache.set(key, { at: now, definitions });
	return definitions;
}

/** Names-only form for `tools/list`; cached by principal and `iamVersion` (IAM.md §5.2). */
const visibilityCache = new Map<string, ReadonlySet<string>>();

function visibilityCacheKey(principal: Principal): string {
	let version = 0;
	const iam = core.iam as { version?: (orgId: string) => number } | undefined;
	if (iam && typeof iam.version === 'function') {
		try {
			version = iam.version(principal.orgId);
		} catch {
			// A missing `iam_state` row is version 0; a query failure must not cache the wrong set.
		}
	}
	// Scopes can differ between two OAuth clients for the same person, so the effective set and
	// the client id are part of the key alongside the org revision.
	const fingerprint = createHash('sha256')
		.update([...principal.permissions].sort().join(','))
		.digest('hex')
		.slice(0, 16);
	return `${principal.orgId}|${principal.kind}|${principal.userId}|${principal.clientId ?? principal.keyId ?? ''}|${version}|${fingerprint}`;
}

export function visibleToolNames(principal: Principal): ReadonlySet<string> {
	const key = visibilityCacheKey(principal);
	const cached = visibilityCache.get(key);
	if (cached) return cached;
	const names = new Set(visibleTools(principal).map((definition) => definition.name));
	// Bounded like the other permission caches; a flood of MCP clients must not grow it forever.
	if (visibilityCache.size >= 1_000) visibilityCache.clear();
	visibilityCache.set(key, names);
	return names;
}

export const mcpHandler = createMcpHandler(
	({ authInfo, era, requestInfo }) => {
		const principal = principalFor(authInfo);
		return buildServer(principal, era, undefined, 'mcp', visibleToolNames(principal), toolsetsFromRequest(requestInfo));
	},
	{
		legacy: 'stateless',
		onerror: (error) => console.error('[mcp]', error),
	},
);

export { effectivePermissions, type Role };
