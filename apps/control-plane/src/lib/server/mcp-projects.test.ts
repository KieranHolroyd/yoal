import { describe, expect, mock, test } from 'bun:test';
import { principalStub } from './principal-stub.test-support';
import { DEFAULT_FEATURES, roles, type Principal } from '@yoal/contracts';

/**
 * `get_project` (MCP) against a fake `core`: the reply carries the awaited project view plus its
 * deployments, and an unknown slug comes back as a tool error rather than an unhandled rejection.
 */

const project = { id: 'prj_1', slug: 'shop', orgId: 'org_1' };
const view = { id: 'prj_1', slug: 'shop', name: 'Shop', accessModes: ['public'], deploymentCount: 3 };

const fakeCore = {
	ctx: { config: { features: { ...DEFAULT_FEATURES }, platformOrigin: 'https://control.test' } },
	audit: { record: () => undefined },
	iam: {},
	projects: {
		requireRow: (_principal: Principal, slug: string) => {
			if (slug !== project.slug) throw new Error(`Project "${slug}" not found`);
			return project;
		},
		get: async (_principal: Principal, slug: string) => {
			if (slug !== project.slug) throw new Error(`Project "${slug}" not found`);
			return view;
		},
	},
	deployments: {
		list: () => [{ id: 'dep_1', status: 'live' }],
	},
};

mock.module('./core', () => ({ core: fakeCore }));
mock.module('./config', () => ({ platformOrigin: 'https://control.test', authSecret: 'test-secret' }));
mock.module('./principal', () => principalStub({ principalFromMcp: () => undefined }));

const { assistantTools } = await import('./assistant/tools');

const owner: Principal = {
	kind: 'user',
	userId: 'user_owner',
	orgId: 'org_1',
	role: 'owner',
	permissions: new Set(roles.owner),
};

async function call(name: string, args: Record<string, unknown>) {
	const tool = assistantTools(owner).find((entry) => entry.name === name);
	if (!tool) throw new Error(`no tool ${name}`);
	return tool.run(args);
}

describe('get_project', () => {
	test('returns the awaited project view together with its deployments', async () => {
		const result = await call('get_project', { project: 'shop' });
		expect(result.ok).toBe(true);
		expect(JSON.parse(result.text)).toEqual({
			...view,
			deployments: [{ id: 'dep_1', status: 'live' }],
		});
	});

	test('an unknown slug is reported as a tool error', async () => {
		const result = await call('get_project', { project: 'nope' });
		expect(result.ok).toBe(false);
		expect(result.text).toContain('not found');
	});
});
