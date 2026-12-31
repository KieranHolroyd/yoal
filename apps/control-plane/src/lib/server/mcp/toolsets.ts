/**
 * Named MCP toolsets (D352): coarse groups of tool domains a client can ask for with
 * `/mcp?toolsets=deploy,logs`, so an agent that only deploys does not load 260 tool schemas.
 *
 * Every tool belongs to exactly one toolset (the entry file tags them as it registers each domain
 * module). `core` (whoami, docs, usage and quotas) is always on. Toolsets only narrow what
 * `tools/list` offers; they never grant anything: a tool is still listed only when the caller's
 * grants cover it, and every call is checked by the service layer as before.
 */
export const MCP_TOOLSETS = [
	'core',
	'projects',
	'deploy',
	'data',
	'logs',
	'observe',
	'iam',
	'fleet',
	'kubernetes',
	'email',
	'pipelines',
	'ai',
] as const;

export type McpToolset = (typeof MCP_TOOLSETS)[number];

/** What each toolset covers, for docs and for the 400 that names the valid values. */
export const MCP_TOOLSET_SUMMARY: Record<McpToolset, string> = {
	core: 'whoami, docs search and reading, usage and quotas (always on)',
	projects: 'projects, app errors, mass delete/restore, blueprints, custom domains, site access and share links',
	deploy: 'deploys, deployments, builds, environments, workloads and scaling, functions, jobs, cron, project secrets, the container console and registry images',
	data: 'databases (backups, PITR, replicas, credentials), backup targets, object storage, app volumes, queue brokers and queues',
	logs: 'logs, the Logs Explorer and log drains',
	observe: 'status, metrics, telemetry dashboards, alert rules, SLOs and event notifications',
	iam: 'roles, access explanations, service accounts, bindings, access requests and the audit log',
	fleet: 'nodes, fleet, HA status and checks, node capacity and the organisation list (platform reads)',
	kubernetes: 'managed Kubernetes clusters and configs from plain language',
	email: 'email domains, sending and delivery, suppressions, sandbox recipients, receiving addresses and received mail',
	pipelines: 'pipeline runs, dispatch, re-run and cancel',
	ai: 'AI models, dedicated model servers, aliases and usage',
};

export const isMcpToolset = (value: string): value is McpToolset => (MCP_TOOLSETS as readonly string[]).includes(value);

/**
 * Parse a `toolsets` query value: a comma-separated list of names. Absent, empty or `all` means
 * every toolset (`undefined`). `core` is always added. An unknown name is an error, so a typo
 * surfaces when the client connects instead of as missing tools.
 */
export function parseToolsets(value: string | null | undefined):
	| { ok: true; toolsets: ReadonlySet<McpToolset> | undefined }
	| { ok: false; error: string } {
	const names = (value ?? '')
		.split(',')
		.map((name) => name.trim().toLowerCase())
		.filter(Boolean);
	if (names.length === 0 || names.includes('all')) return { ok: true, toolsets: undefined };
	const unknown = names.filter((name) => !isMcpToolset(name));
	if (unknown.length > 0)
		return {
			ok: false,
			error: `Unknown toolset${unknown.length === 1 ? '' : 's'}: ${unknown.join(', ')}. Valid toolsets: ${MCP_TOOLSETS.join(', ')} (or all).`,
		};
	return { ok: true, toolsets: new Set<McpToolset>(['core', ...(names as McpToolset[])]) };
}

/** The toolsets an MCP request asked for with `?toolsets=`; a malformed value means all of them. */
export function toolsetsFromRequest(request: Request | undefined): ReadonlySet<McpToolset> | undefined {
	if (!request) return undefined;
	let value: string | null;
	try {
		value = new URL(request.url).searchParams.get('toolsets');
	} catch {
		return undefined;
	}
	const parsed = parseToolsets(value);
	return parsed.ok ? parsed.toolsets : undefined;
}
