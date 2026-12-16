import { describe, expect, mock, test } from 'bun:test';
import { principalStub } from './principal-stub.test-support';
import { DEFAULT_FEATURES, roles, type Principal } from '@yoal/contracts';

/**
 * Preview, deploy-hook, environment-variable, health and change-preview tools (D354) against a fake
 * `core`: each tool reaches the service the REST routes use, settings merge, overrides carry no secret
 * values, and the destructive ones are marked and confirmed.
 */

const project = { id: 'prj_1', slug: 'shop', orgId: 'org_1' };
const calls: Array<{ method: string; args: unknown[] }> = [];
const record =
	(method: string, result: unknown = { ok: true }) =>
	(...args: unknown[]) => {
		calls.push({ method, args });
		return typeof result === 'function' ? (result as (...a: unknown[]) => unknown)(...args) : result;
	};

const fakeCore = {
	ctx: { config: { features: { ...DEFAULT_FEATURES }, platformOrigin: 'https://control.test' } },
	audit: { record: () => undefined },
	iam: {},
	projects: {
		requireRow: (_principal: Principal, slug: string) => {
			if (slug !== project.slug) throw new Error(`Project "${slug}" not found`);
			return project;
		},
	},
	previews: {
		list: record('previews.list', [{ number: 7, state: 'ready', databases: [] }]),
		settings: record('previews.settings', { enabled: false }),
		updateSettings: record('previews.updateSettings', (_p: unknown, _r: unknown, input: unknown) => ({ enabled: true, ...(input as object) })),
		get: record('previews.get', { number: 7, databases: ['db_1'] }),
		remove: record('previews.remove', { number: 7, state: 'closed' }),
	},
	deployRuntime: {
		listHooks: record('deployRuntime.listHooks', [{ id: 'dhk_1', name: 'CMS' }]),
		createHook: record('deployRuntime.createHook', { id: 'dhk_2', name: 'CMS', token: 'yhk_secret', url: 'https://control.test/api/hooks/deploy/yhk_secret' }),
		rotateHook: record('deployRuntime.rotateHook', { id: 'dhk_1', token: 'yhk_new' }),
		revokeHook: record('deployRuntime.revokeHook', undefined),
		testHealth: record('deployRuntime.testHealth', { status: 200, latencyMs: 12 }),
	},
	environments: {
		scopes: record('environments.scopes', [{ scope: 'production' }, { scope: 'preview' }]),
		setOverrides: record('environments.setOverrides', { restarted: true }),
	},
	deployments: { changePreview: record('deployments.changePreview', { spec: [], env: [], secrets: [] }) },
};

mock.module('./core', () => ({ core: fakeCore }));
mock.module('./config', () => ({ platformOrigin: 'https://control.test', authSecret: 'test-secret' }));
mock.module('./principal', () => principalStub({ principalFromMcp: () => undefined }));

const { yoalToolDefinitions, visibleTools } = await import('./mcp');
const { assistantTools } = await import('./assistant/tools');

const principalWith = (role: 'owner' | 'deployer' | 'viewer'): Principal => ({
	kind: 'user',
	userId: `user_${role}`,
	orgId: 'org_1',
	role,
	permissions: new Set(roles[role]),
});
const owner = principalWith('owner');

async function call(name: string, args: Record<string, unknown>) {
	const tool = assistantTools(owner).find((entry) => entry.name === name);
	if (!tool) throw new Error(`no tool ${name}`);
	return tool.run(args);
}
const last = (method: string) => calls.filter((entry) => entry.method === method).at(-1);

describe('deploy runtime MCP tools (D354)', () => {
	test('set_preview_settings passes only the fields given, so the service merges', async () => {
		const result = await call('set_preview_settings', { project: 'shop', allowBots: true });
		expect(result.ok).toBe(true);
		expect(last('previews.updateSettings')?.args[2]).toEqual({ allowBots: true });
	});

	test('reads reach their services', async () => {
		for (const [tool, method] of [
			['list_pull_request_previews', 'previews.list'],
			['get_preview_settings', 'previews.settings'],
			['list_deploy_hooks', 'deployRuntime.listHooks'],
			['get_environment_variables', 'environments.scopes'],
		] as const) {
			const result = await call(tool, { project: 'shop' });
			expect({ tool, ok: result.ok }).toEqual({ tool, ok: true });
			expect(last(method)).toBeDefined();
		}
		await call('test_health', { project: 'shop', path: '/healthz' });
		expect(last('deployRuntime.testHealth')?.args[2]).toEqual({ path: '/healthz', environment: undefined });
		await call('preview_deployment_change', { project: 'shop', deployment: 'abc123', environment: 'staging' });
		expect(last('deployments.changePreview')?.args.slice(2)).toEqual(['abc123', 'staging']);
	});

	test('create_deploy_hook returns the URL once and passes name and ref', async () => {
		const result = await call('create_deploy_hook', { project: 'shop', name: 'CMS', ref: 'main' });
		expect(result.ok).toBe(true);
		expect(JSON.parse(result.text)).toMatchObject({ id: 'dhk_2', url: expect.stringContaining('/api/hooks/deploy/') });
		expect(last('deployRuntime.createHook')?.args[2]).toEqual({ name: 'CMS', ref: 'main' });
	});

	test('set_environment_variables sends references only, never new secret values', async () => {
		const result = await call('set_environment_variables', { project: 'shop', scope: 'env:staging', env: { MODE: 'staging' } });
		expect(result.ok).toBe(true);
		expect(last('environments.setOverrides')?.args[2]).toEqual({
			scope: 'env:staging',
			env: { MODE: 'staging' },
			secrets: [],
			unset: [],
			newSecrets: [],
		});
	});

	test('destructive tools are marked, and act in the assistant (which confirms in its own UI)', async () => {
		const definitions = new Map(yoalToolDefinitions(owner).map((tool) => [tool.name, tool]));
		for (const name of ['remove_pull_request_preview', 'revoke_deploy_hook', 'set_environment_variables'])
			expect({ name, destructive: definitions.get(name)?.config.annotations?.destructiveHint }).toEqual({ name, destructive: true });
		for (const name of ['list_pull_request_previews', 'list_deploy_hooks', 'get_environment_variables', 'test_health', 'preview_deployment_change'])
			expect({ name, readOnly: definitions.get(name)?.config.annotations?.readOnlyHint }).toEqual({ name, readOnly: true });
		expect((await call('remove_pull_request_preview', { project: 'shop', number: 7 })).ok).toBe(true);
		expect(last('previews.remove')?.args[2]).toBe(7);
		expect((await call('revoke_deploy_hook', { project: 'shop', hook: 'dhk_1' })).ok).toBe(true);
		expect(last('deployRuntime.revokeHook')?.args[2]).toBe('dhk_1');
	});

	test('tools/list offers writes only with their permissions', () => {
		const names = (role: 'owner' | 'deployer' | 'viewer') => new Set(visibleTools(principalWith(role)).map((tool) => tool.name));
		expect(names('viewer').has('list_deploy_hooks')).toBe(true);
		expect(names('viewer').has('create_deploy_hook')).toBe(false);
		expect(names('viewer').has('set_preview_settings')).toBe(false);
		expect(names('owner').has('revoke_deploy_hook')).toBe(true);
	});
});
