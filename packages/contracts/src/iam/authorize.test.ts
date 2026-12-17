import { describe, expect, test } from 'bun:test';
import {
	authorize,
	compileGrants,
	ipInCidr,
	type Binding,
	type Guardrail,
	type ResourceRef,
} from './authorize.ts';
import type { Permission } from './catalog.ts';

const now = Date.UTC(2026, 10, 8, 12, 0, 0);

function binding(overrides: Partial<Binding> = {}): Binding {
	return {
		id: 'bind_1',
		roleId: 'viewer',
		permissions: ['project:read'],
		scope: { type: 'org' },
		...overrides,
	};
}

function grants(
	bindings: Binding[],
	extra: { guardrails?: Guardrail[]; restriction?: Parameters<typeof compileGrants>[0]['restriction'] } = {},
) {
	return compileGrants({ orgId: 'org_1', bindings, ...extra });
}

function check(
	compiled: ReturnType<typeof grants>,
	resource: ResourceRef,
	permission: Permission = 'project:read',
) {
	return authorize(compiled, { permission, resource, context: { now } });
}

describe('scope nesting', () => {
	const project: ResourceRef = { type: 'project', id: 'prj_1' };
	const environment: ResourceRef = { type: 'environment', id: 'env_1', projectId: 'prj_1' };
	const database: ResourceRef = { type: 'database', id: 'db_1', projectId: 'prj_1', environmentId: 'env_1' };

	test('an org binding covers every org resource', () => {
		const compiled = grants([binding()]);
		expect(check(compiled, { type: 'org' }).allow).toBe(true);
		expect(check(compiled, project).allow).toBe(true);
		expect(check(compiled, environment).allow).toBe(true);
		expect(check(compiled, database).allow).toBe(true);
	});

	test('an environment binding does not widen to the whole project', () => {
		const compiled = grants([
			binding({
				permissions: ['deployment:create'],
				scope: { type: 'environment', projectId: 'prj_1', id: 'env_1' },
			}),
		]);
		expect(check(compiled, environment, 'deployment:create').allow).toBe(true);
		expect(check(compiled, database, 'deployment:create').allow).toBe(true);
		expect(check(compiled, project, 'deployment:create').allow).toBe(false);
		expect(
			check(
				compiled,
				{ type: 'environment', id: 'env_2', projectId: 'prj_1' },
				'deployment:create',
			).allow,
		).toBe(false);
	});

	test('a resource binding covers that row only', () => {
		const compiled = grants([
			binding({ permissions: ['database:read'], scope: { type: 'database', id: 'db_1' } }),
		]);
		expect(check(compiled, { type: 'database', id: 'db_1' }, 'database:read').allow).toBe(true);
		expect(check(compiled, { type: 'database', id: 'db_2' }, 'database:read').allow).toBe(false);
		// An attachment never confers access to the attached resource.
		expect(check(compiled, { type: 'storage', id: 'st_1' }, 'storage:read').allow).toBe(false);
	});

	test('a platform binding never confers org access', () => {
		const compiled = grants([
			binding({ permissions: ['org:read'], scope: { type: 'platform' } }),
		]);
		expect(check(compiled, { type: 'platform' }, 'org:read').allow).toBe(true);
		expect(check(compiled, { type: 'org' }, 'org:read').allow).toBe(false);
		expect(check(compiled, { type: 'project', id: 'prj_1' }, 'org:read').allow).toBe(false);
	});
});

describe('the decision', () => {
	test('no binding is a plain deny, not an error', () => {
		const decision = check(grants([]), { type: 'org' });
		expect(decision).toMatchObject({ allow: false, reason: 'no-binding' });
	});

	test('an expired binding stops allowing without a sweep', () => {
		const compiled = grants([binding({ expiresAt: now - 1 })]);
		expect(check(compiled, { type: 'org' })).toMatchObject({ allow: false, reason: 'expired' });
		expect(check(grants([binding({ expiresAt: now + 1 })]), { type: 'org' }).allow).toBe(true);
	});
});

describe('conditions', () => {
	test('fresh auth needs a strong verification inside the window', () => {
		const compiled = grants([binding({ condition: { op: 'freshAuth', class: 'strong' } })]);
		const at = (verification: { class: 'strong' | 'basic'; at: number }, at = now) =>
			authorize(compiled, {
				permission: 'project:read',
				resource: { type: 'org' },
				context: { now: at, verification, freshWindowMs: 60_000 },
			}).allow;
		expect(at({ class: 'strong', at: now - 1_000 })).toBe(true);
		expect(at({ class: 'basic', at: now - 1_000 })).toBe(false);
		expect(at({ class: 'strong', at: now - 60_000 })).toBe(false);
	});

	test('an unknown condition fails closed', () => {
		const compiled = grants([
			binding({ condition: { op: 'weekday' } as unknown as Binding['condition'] }),
		]);
		expect(check(compiled, { type: 'org' })).toMatchObject({ allow: false, reason: 'condition' });
	});
});

describe('restrictions and guardrails', () => {
	test('resource-limited tokens cannot reach other resources', () => {
		const compiled = grants(
			[binding({ permissions: ['database:read'], scope: { type: 'org' } })],
			{ restriction: { resources: ['database:db_1'] } },
		);
		expect(check(compiled, { type: 'database', id: 'db_1' }, 'database:read').allow).toBe(true);
		expect(check(compiled, { type: 'database', id: 'db_2' }, 'database:read')).toMatchObject({
			allow: false,
			reason: 'restricted',
		});
	});

	test('a guardrail beats any allow', () => {
		const compiled = grants([binding()], {
			guardrails: [{ id: 'guard_1', permissions: ['project:*'] }],
		});
		expect(check(compiled, { type: 'org' })).toMatchObject({
			allow: false,
			reason: 'guardrail',
			via: 'guard_1',
		});
	});
});

describe('withChain', () => {
	const project: ResourceRef = { type: 'project', id: 'prj_1', projectId: 'prj_1' } as ResourceRef;

	test('the decision matches the full walk, without building the chain', () => {
		const compiled = grants([
			binding({ id: 'bind_a', scope: { type: 'project', id: 'prj_2' } }),
			binding({ id: 'bind_b' }),
			binding({ id: 'bind_c' }),
		]);
		const full = authorize(compiled, { permission: 'project:read', resource: project, context: { now } });
		const short = authorize(compiled, {
			permission: 'project:read',
			resource: project,
			context: { now },
			withChain: false,
		});
		expect(short).toMatchObject({ allow: full.allow, reason: full.reason, via: full.via });
		expect(full.chain.length).toBe(3);
		expect(short.chain).toEqual([]);
	});

	test('deny reasons are the same with and without the chain', () => {
		const compiled = grants([binding({ id: 'bind_x', expiresAt: now - 1 })]);
		const request = { permission: 'project:read' as const, resource: project, context: { now } };
		expect(authorize(compiled, { ...request, withChain: false })).toMatchObject({
			allow: false,
			reason: 'expired',
		});
		expect(authorize(compiled, request).reason).toBe('expired');
	});

	test('a guardrail still beats an allow when the chain is not built', () => {
		const compiled = grants([binding()], {
			guardrails: [{ id: 'gr_1', permissions: ['project:read'] }],
		});
		expect(
			authorize(compiled, {
				permission: 'project:read',
				resource: { type: 'org', id: 'org_1' } as ResourceRef,
				context: { now },
				withChain: false,
			}),
		).toMatchObject({ allow: false, reason: 'guardrail', via: 'gr_1' });
	});
});

describe('ipInCidr', () => {
	test('unparseable input fails closed', () => {
		expect(ipInCidr('::1', '10.0.0.0/8')).toBe(false);
		expect(ipInCidr('10.0.0.1', 'not-a-cidr')).toBe(false);
		expect(ipInCidr('999.0.0.1', '10.0.0.0/8')).toBe(false);
	});
});
