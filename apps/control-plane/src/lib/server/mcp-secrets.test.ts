import { describe, expect, mock, test } from 'bun:test';
import { principalStub } from './principal-stub.test-support';
import { DEFAULT_FEATURES, roles, type Permission, type Principal } from '@yoal/contracts';

/**
 * Project secret tools (D350) and toolsets (D352) against a fake `core`: values never come back
 * or reach the audit log, writes need the REST `secret:*` permissions, and every tool belongs to
 * exactly one toolset.
 */

interface Row {
	id: string;
	name: string;
	type: 'secret' | 'env';
	version: number;
	projectId: string | null;
	value: string;
	deleted: boolean;
	createdAt: string;
}

const rows: Row[] = [];
const audits: Array<{ action: string; args: unknown; result: string }> = [];
let nextId = 1;
const project = { id: 'prj_1', slug: 'shop', orgId: 'org_1' };

/** A row as the service returns it: metadata only. */
const view = ({ id, name, type, version, projectId, createdAt }: Row) => ({ id, name, type, version, projectId, createdAt });

const live = (projectId: string | null, name: string) =>
	rows.filter((row) => !row.deleted && row.projectId === projectId && row.name === name).sort((a, b) => b.version - a.version);

const fakeCore = {
	ctx: { config: { features: { ...DEFAULT_FEATURES }, platformOrigin: 'https://control.test' } },
	audit: { record: (entry: { action: string; args: unknown; result: string }) => audits.push(entry) },
	iam: {},
	projects: {
		requireRow: (_principal: Principal, slug: string) => {
			if (slug !== project.slug) throw new Error(`Project "${slug}" not found`);
			return project;
		},
	},
	workloads: { projectSpec: () => ({ secrets: [{ name: 'API_KEY' }] }) },
	secrets: {
		latest: (_orgId: string, projectId: string | null, name: string) => live(projectId, name)[0] ?? null,
		resolve: (_orgId: string, projectId: string | null, name: string) => {
			if (projectId && live(projectId, name).length) return { scope: 'project', versions: [] };
			return live(null, name).length ? { scope: 'org', versions: [] } : null;
		},
		set: async (principal: Principal, input: { name: string; value: string; projectId: string | null; type?: 'secret' | 'env' }) => {
			const latest = live(input.projectId, input.name)[0];
			const needed: Permission = latest ? 'secret:update' : 'secret:create';
			if (!principal.permissions.has(needed)) throw new Error(`Missing permission ${needed}`);
			const row: Row = {
				id: `sec_${nextId++}`,
				name: input.name,
				type: input.type ?? 'secret',
				version: (latest?.version ?? 0) + 1,
				projectId: input.projectId,
				value: input.value,
				deleted: false,
				createdAt: new Date(0).toISOString(),
			};
			rows.push(row);
			return view(row);
		},
		list: (principal: Principal, options: { projectId?: string | null; visibleTo?: string }) => {
			if (!principal.permissions.has('secret:read-metadata')) throw new Error('Missing permission secret:read-metadata');
			return rows
				.filter((row) => !row.deleted)
				.filter((row) => (options.visibleTo ? row.projectId === null || row.projectId === options.visibleTo : row.projectId === (options.projectId ?? null)))
				.map(view);
		},
		delete: async (principal: Principal, id: string) => {
			if (!principal.permissions.has('secret:delete')) throw new Error('Missing permission secret:delete');
			const row = rows.find((entry) => entry.id === id);
			if (row) row.deleted = true;
		},
	},
};

mock.module('./core', () => ({ core: fakeCore }));
mock.module('./config', () => ({ platformOrigin: 'https://control.test', authSecret: 'test-secret' }));
/** The principal the fake `principalFromMcp` resolves, for calls through the real MCP handler. */
let mcpPrincipal: Principal | undefined;
mock.module('./principal', () => principalStub({ principalFromMcp: () => mcpPrincipal }));

const { mcpHandler, yoalToolDefinitions, visibleTools } = await import('./mcp');
const { assistantTools } = await import('./assistant/tools');
const { toolRegistrar } = await import('./mcp/registry');
const { MCP_TOOLSETS, parseToolsets } = await import('./mcp/toolsets');

const principalWith = (role: 'owner' | 'deployer' | 'viewer'): Principal => ({
	kind: 'user',
	userId: `user_${role}`,
	orgId: 'org_1',
	role,
	permissions: new Set(roles[role]),
});
const owner = principalWith('owner');

async function call(principal: Principal, name: string, args: Record<string, unknown>) {
	const tool = assistantTools(principal).find((entry) => entry.name === name);
	if (!tool) throw new Error(`no tool ${name}`);
	return tool.run(args);
}

describe('project secret tools', () => {
	test('set_secret stores a value without returning or auditing it', async () => {
		const first = await call(owner, 'set_secret', { project: 'shop', name: 'API_KEY', value: 'hunter2-value' });
		expect(first.ok).toBe(true);
		expect(first.text).not.toContain('hunter2-value');
		expect(JSON.parse(first.text)).toMatchObject({ project: 'shop', name: 'API_KEY', version: 1, created: true, referenced: true });

		const second = await call(owner, 'set_secret', { project: 'shop', name: 'API_KEY', value: 'second-value' });
		expect(JSON.parse(second.text)).toMatchObject({ version: 2, created: false });

		const entries = audits.filter((entry) => entry.action === 'assistant.set_secret');
		expect(entries).toHaveLength(2);
		for (const entry of entries) {
			expect(JSON.stringify(entry.args)).not.toContain('hunter2-value');
			expect(JSON.stringify(entry.args)).not.toContain('second-value');
			expect((entry.args as { value: string }).value).toBe('[redacted]');
		}
	});

	test('set_secret refuses names that are not UPPER_SNAKE_CASE', async () => {
		const result = await call(owner, 'set_secret', { project: 'shop', name: 'api-key', value: 'x' });
		expect(result.ok).toBe(false);
	});

	test('list_secrets shows one row per name and scope, never a value', async () => {
		rows.push({ id: 'sec_org', name: 'API_KEY', type: 'secret', version: 4, projectId: null, value: 'org-value', deleted: false, createdAt: new Date(0).toISOString() });
		const result = await call(principalWith('viewer'), 'list_secrets', { project: 'shop' });
		expect(result.ok).toBe(true);
		expect(result.text).not.toContain('second-value');
		expect(result.text).not.toContain('org-value');
		const body = JSON.parse(result.text) as { secrets: Array<Record<string, unknown>> };
		expect(body.secrets).toEqual([
			expect.objectContaining({ name: 'API_KEY', scope: 'org', version: 4, versions: 1, shadowedByProject: true }),
			expect.objectContaining({ name: 'API_KEY', scope: 'project', version: 2, versions: 2, shadowsOrg: true, referenced: true }),
		]);
	});

	test('delete_secret removes every project version and falls back to the org secret', async () => {
		const result = await call(owner, 'delete_secret', { project: 'shop', name: 'API_KEY' });
		expect(result.ok).toBe(true);
		expect(JSON.parse(result.text)).toMatchObject({ deletedVersions: [2, 1], fallsBackToOrg: true });
		expect(live(project.id, 'API_KEY')).toHaveLength(0);
		const missing = await call(owner, 'delete_secret', { project: 'shop', name: 'API_KEY' });
		expect(missing.ok).toBe(false);
	});

	test('tools/list offers each tool only with its REST permissions', () => {
		const names = (role: 'owner' | 'deployer' | 'viewer') => new Set(visibleTools(principalWith(role)).map((tool) => tool.name));
		expect(names('viewer').has('list_secrets')).toBe(true);
		expect(names('viewer').has('set_secret')).toBe(false);
		expect(names('deployer').has('set_secret')).toBe(true);
		expect(names('deployer').has('delete_secret')).toBe(false);
		expect(names('owner').has('delete_secret')).toBe(true);
		const definitions = new Map(yoalToolDefinitions(owner).map((tool) => [tool.name, tool]));
		expect(definitions.get('delete_secret')?.config.annotations?.destructiveHint).toBe(true);
		expect(definitions.get('list_secrets')?.config.annotations?.readOnlyHint).toBe(true);
	});

	test('set_secret asks for secret:update only when the name already exists', async () => {
		await call(owner, 'set_secret', { project: 'shop', name: 'EXISTING', value: 'v' });
		const challenge = yoalToolDefinitions(owner).find((tool) => tool.name === 'set_secret')?.config.scopeChallenge as (
			context: unknown,
		) => Promise<{ scopes: string[] } | undefined>;
		const context = (scopes: string[], name: string) => ({
			authInfo: { scopes },
			request: { params: { arguments: { project: 'shop', name, value: 'v' } } },
		});
		expect(await challenge(context(['project:read', 'secret:create'], 'BRAND_NEW'))).toBeUndefined();
		expect((await challenge(context(['project:read', 'secret:create'], 'EXISTING')))?.scopes).toContain('secret:update');
		expect(await challenge(context(['project:read', 'secret:update'], 'EXISTING'))).toBeUndefined();
	});
});

describe('toolsets', () => {
	test('every tool belongs to exactly one known toolset', () => {
		for (const tool of yoalToolDefinitions(owner))
			expect({ name: tool.name, known: MCP_TOOLSETS.includes(tool.toolset!) }).toEqual({ name: tool.name, known: true });
		const byName = new Map(yoalToolDefinitions(owner).map((tool) => [tool.name, tool.toolset]));
		expect(byName.get('whoami')).toBe('core');
		expect(byName.get('set_secret')).toBe('deploy');
		expect(byName.get('query_logs')).toBe('logs');
		expect(byName.get('list_nodes')).toBe('fleet');
		expect(byName.get('list_pipeline_runs')).toBe('pipelines');
	});

	test('parseToolsets adds core, treats empty and all as everything and rejects unknown names', () => {
		expect(parseToolsets(null)).toEqual({ ok: true, toolsets: undefined });
		expect(parseToolsets('all')).toEqual({ ok: true, toolsets: undefined });
		const parsed = parseToolsets(' Deploy , logs');
		expect(parsed.ok && [...parsed.toolsets!].sort()).toEqual(['core', 'deploy', 'logs']);
		const bad = parseToolsets('deploy,databases');
		expect(bad.ok).toBe(false);
		expect(!bad.ok && bad.error).toContain('databases');
	});

	test('a toolset filter registers only those toolsets and core', () => {
		const sink: Array<{ name: string }> = [];
		const toolFor = toolRegistrar({} as never, owner, { sink: sink as never, auditPrefix: 'mcp', toolsets: new Set(['core', 'logs']) });
		const noop = async () => ({ content: [] });
		toolFor('core')('a_core', { title: 'a' }, noop);
		toolFor('logs')('a_logs', { title: 'b' }, noop);
		toolFor('deploy')('a_deploy', { title: 'c' }, noop);
		expect(sink.map((entry) => entry.name)).toEqual(['a_core', 'a_logs']);
	});

	test('the MCP endpoint lists only the toolsets in ?toolsets=', async () => {
		mcpPrincipal = owner;
		const list = async (query: string) => {
			const response = await mcpHandler.fetch(
				new Request(`https://control.test/mcp${query}`, {
					method: 'POST',
					headers: {
						'content-type': 'application/json',
						accept: 'application/json, text/event-stream',
						'mcp-protocol-version': '2025-06-18',
					},
					body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
				}),
				{ authInfo: { token: 't', clientId: 'test', scopes: [] } },
			);
			const raw = await response.text();
			const json = raw.startsWith('{') ? raw : (raw.split('\n').find((line) => line.startsWith('data: ')) ?? '').slice(6);
			return (JSON.parse(json) as { result: { tools: Array<{ name: string }> } }).result.tools.map((tool) => tool.name);
		};
		try {
			const all = await list('');
			const narrowed = await list('?toolsets=logs');
			expect(all.length).toBeGreaterThan(200);
			expect(narrowed).toContain('whoami');
			expect(narrowed).toContain('query_logs');
			expect(narrowed).not.toContain('deploy_site');
			expect(narrowed).not.toContain('set_secret');
			expect(narrowed.length).toBeLessThan(30);
		} finally {
			mcpPrincipal = undefined;
		}
	});
});
