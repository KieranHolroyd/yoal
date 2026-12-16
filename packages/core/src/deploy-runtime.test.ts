import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { auditLog, createDb, deployments, workloads } from '@yoal/db';
import { workloadSpecSchema, type HealthCheckResult } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { compareLink, specDiff } from './deployments.ts';
import { DEPLOY_HOOK_LIMIT } from './deploy-runtime.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-deploy-runtime-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();
const healthCalls: string[] = [];
let healthAnswer: () => Promise<Response> = async () => new Response('ok', { status: 200 });

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		healthFetch: (async (input: string | URL | Request) => {
			healthCalls.push(String(input));
			return healthAnswer();
		}) as typeof fetch,
	},
});

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const file = (path: string, content: string) => ({ path, content, encoding: 'utf8' as const });
const appFiles = (marker: string) => [file('index.js', `console.log(${JSON.stringify(marker)})`), file('package.json', '{"name":"app"}')];

const row = () => core.projects.requireRow(principal, 'app');
const specOf = (id: string) => {
	const stored = core.ctx.db.select().from(deployments).where(eq(deployments.id, id)).get();
	return workloadSpecSchema.parse(JSON.parse(stored!.workloadJson!));
};

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('deploy runtime UX (D380–D386)', () => {
	let nodeToken = '';

	test('setup: an edge node and a process project with base variables', async () => {
		const joined = core.nodes.join({ token: core.nodes.createJoinToken(principal, 'edge').token, name: 'edge' });
		nodeToken = joined.token;
		await core.projects.create(principal, {
			name: 'app',
			slug: 'app',
			runtime: 'process',
			placement: 'auto',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		await core.secrets.set(principal, { name: 'API_KEY', value: 'v1', projectId: row().id });
		await core.secrets.set(principal, { name: 'API_KEY', value: 'v2', projectId: row().id });
		await core.secrets.set(principal, { name: 'STAGING_TOKEN', value: 's', projectId: row().id });
		core.workloads.setSpec(principal, row(), {
			runtime: 'process',
			command: ['bun', 'run', 'start'],
			port: 3000,
			healthPath: '/healthz',
			healthTimeoutSeconds: 90,
			healthIntervalSeconds: 2,
			env: { NODE_ENV: 'production', LOG_LEVEL: 'info', FEATURE_X: 'on' },
			secrets: [{ name: 'API_KEY', delivery: 'env' }],
		});
		core.environments.create(principal, row(), { name: 'Staging', slug: 'staging' });
	});

	describe('per-environment variable overrides (D384)', () => {
		test('an environment overrides, unsets and adds; production stays the base', async () => {
			await core.environments.setOverrides(principal, row(), {
				scope: 'env:staging',
				env: { NODE_ENV: 'staging' },
				secrets: [
					{ name: 'API_KEY', version: 1, delivery: 'env' },
					{ name: 'STAGING_TOKEN', delivery: 'env' },
				],
				unset: ['FEATURE_X'],
			});
			const staging = await core.uploads.deployInline(principal, row(), appFiles('staging'), { environment: 'staging' });
			expect(staging.envScope).toBe('env:staging');
			const spec = specOf(staging.id);
			expect(spec.env).toEqual({ NODE_ENV: 'staging', LOG_LEVEL: 'info' });
			expect(spec.secrets).toEqual([
				{ name: 'API_KEY', version: 1, delivery: 'env' },
				{ name: 'STAGING_TOKEN', delivery: 'env' },
			]);

			const production = await core.uploads.deployInline(principal, row(), appFiles('prod'), { promote: true });
			expect(production.envScope).toBe('production');
			expect(specOf(production.id).env).toEqual({ NODE_ENV: 'production', LOG_LEVEL: 'info', FEATURE_X: 'on' });
			expect(specOf(production.id).secrets).toEqual([{ name: 'API_KEY', delivery: 'env' }]);
		});

		test('previews get the preview scope', async () => {
			await core.environments.setOverrides(principal, row(), { scope: 'preview', env: { LOG_LEVEL: 'debug' } });
			const preview = await core.uploads.deployInline(principal, row(), appFiles('preview'), { promote: false });
			expect(preview.envScope).toBe('preview');
			expect(specOf(preview.id).env.LOG_LEVEL).toBe('debug');
			expect(specOf(preview.id).env.NODE_ENV).toBe('production');
		});

		test('the scopes list carries every environment', () => {
			const scopes = core.environments.scopes(principal, row());
			expect(scopes.map((scope) => scope.scope)).toEqual(['production', 'preview', 'env:staging']);
			expect(scopes[2]!.overrides.unset).toEqual(['FEATURE_X']);
		});

		test('refuses production, contradictions, missing secrets and new values for a shared secret', async () => {
			await expect(core.environments.setOverrides(principal, row(), { scope: 'production', env: { A: '1' } })).rejects.toThrow(
				/base variables/,
			);
			await expect(
				core.environments.setOverrides(principal, row(), { scope: 'env:staging', env: { A: '1' }, unset: ['A'] }),
			).rejects.toThrow(/Keep one/);
			await expect(
				core.environments.setOverrides(principal, row(), { scope: 'env:staging', secrets: [{ name: 'NOPE', delivery: 'env' }] }),
			).rejects.toThrow(/does not exist/);
			await expect(
				core.environments.setOverrides(principal, row(), {
					scope: 'env:staging',
					newSecrets: [{ name: 'API_KEY', value: 'other' }],
				}),
			).rejects.toThrow(/change it everywhere/);
			await expect(core.environments.setOverrides(principal, row(), { scope: 'env:nope', env: { A: '1' } })).rejects.toThrow();
		});

		test('saving a scope restarts the running app only when it was deployed there', async () => {
			// The running app is the preview deployment (one workload per project, D44).
			const { restarted } = await core.environments.setOverrides(principal, row(), { scope: 'preview', env: { LOG_LEVEL: 'trace' } });
			expect(restarted).toBe(true);
			const liveRow = core.ctx.db.select().from(workloads).where(eq(workloads.projectId, row().id)).get()!;
			expect(core.workloads.liveSpec(row(), liveRow).env.LOG_LEVEL).toBe('trace');
			const other = await core.environments.setOverrides(principal, row(), { scope: 'env:staging', env: { NODE_ENV: 'stage' } });
			expect(other.restarted).toBe(false);
		});

		test('a base save keeps the live scope overrides on the running copy', async () => {
			const spec = core.workloads.projectSpec(row())!;
			core.workloads.setSpec(principal, row(), { ...spec, env: { ...spec.env, EXTRA: 'yes' } });
			const live = core.ctx.db.select().from(workloads).where(eq(workloads.projectId, row().id)).get()!;
			const liveSpec = core.workloads.liveSpec(row(), live);
			expect(liveSpec.env.EXTRA).toBe('yes');
			expect(liveSpec.env.LOG_LEVEL).toBe('trace');
		});

		test('audits names, never values', () => {
			const rows = core.ctx.db.select().from(auditLog).where(eq(auditLog.action, 'environment.set_variables')).all();
			expect(rows.length).toBeGreaterThan(0);
			expect(rows.map((item) => item.argsJson).join('\n')).not.toContain('"trace"');
		});
	});

	describe('health settings (D381)', () => {
		test('per-app timeout and interval reach the desired state', async () => {
			const state = await core.nodes.desiredState(nodeToken);
			const workload = state.workloads.find((item) => item.projectSlug === 'app')!;
			expect(workload.healthTimeoutSeconds).toBe(90);
			expect(workload.healthIntervalSeconds).toBe(2);
			// Readiness needs RELEASE_PHASE; it is not rendered while unset.
			expect(workload.readinessPath).toBeUndefined();
		});

		test('an interval longer than the timeout is refused', () => {
			const spec = core.workloads.projectSpec(row())!;
			expect(() => core.workloads.setSpec(principal, row(), { ...spec, healthTimeoutSeconds: 5, healthIntervalSeconds: 10 })).toThrow();
		});

		test('Test now calls the health path through the platform route', async () => {
			healthAnswer = async () => new Response('ok', { status: 204 });
			const result: HealthCheckResult = await core.deployRuntime.testHealth(principal, row());
			expect(healthCalls.at(-1)).toBe('https://app.sites.test/healthz');
			expect(result).toMatchObject({ status: 204, ok: true, path: '/healthz', message: null });
			expect(result.latencyMs).toBeGreaterThanOrEqual(0);
		});

		test('a protected environment answers its sign-in, and a failure has no status', async () => {
			healthAnswer = async () => new Response(null, { status: 302, headers: { location: '/login' } });
			const protectedResult = await core.deployRuntime.testHealth(principal, row(), { environment: 'staging', path: '/ready' });
			expect(healthCalls.at(-1)).toBe('https://app--staging.sites.test/ready');
			expect(protectedResult.ok).toBe(false);
			expect(protectedResult.message).toContain('protected');
			healthAnswer = async () => {
				throw new Error('connection refused');
			};
			const failed = await core.deployRuntime.testHealth(principal, row());
			expect(failed).toMatchObject({ status: null, ok: false });
			expect(failed.message).toContain('connection refused');
		});
	});

	describe('rollback and promote preview (D380)', () => {
		test('the rollback target is named before anything moves', async () => {
			const current = row().productionDeploymentId!;
			const target = core.deployments.rollbackTarget(principal, row());
			expect(target).toBeNull(); // only one deployment was ever promoted to production
			clock += 1000;
			const next = await core.uploads.deployInline(principal, row(), appFiles('prod-2'), { promote: true });
			const previous = core.deployments.rollbackTarget(principal, row());
			expect(previous?.id).toBe(current);
			const preview = core.deployments.changePreview(principal, row(), current);
			expect(preview.backwards).toBe(true);
			expect(preview.from?.id).toBe(next.id);
			expect(preview.to.id).toBe(current);
			expect(preview.releaseChanged).toBe(true);
			// The project spec gained EXTRA after `current` was created.
			expect(preview.env.removed).toEqual(['EXTRA']);
		});

		test('promoting an older deployment is audited as a rollback', async () => {
			const older = core.deployments.rollbackTarget(principal, row())!;
			const from = row().productionDeploymentId;
			await core.deployments.promote(principal, row(), older.id);
			const audit = core.ctx.db.select().from(auditLog).where(eq(auditLog.action, 'deployment.promote')).all().at(-1)!;
			expect(JSON.parse(audit.argsJson!)).toMatchObject({ rollback: true, from });
		});

		test('promoting a staging deployment shows its variables moving with it', async () => {
			const staging = core.deployments.list(principal, row()).find((item) => item.envScope === 'env:staging')!;
			const preview = core.deployments.changePreview(principal, row(), staging.id);
			expect(preview.to.envScope).toBe('env:staging');
			expect(preview.env.changed).toContain('NODE_ENV');
			expect(preview.secrets.added).toContain('STAGING_TOKEN');
		});
	});

	describe('deploy hooks (D383)', () => {
		let token = '';
		let hookId = '';

		test('a hook is shown once and stored hashed', () => {
			const hook = core.deployRuntime.createHook(principal, row(), { name: 'CMS' });
			token = hook.token;
			hookId = hook.id;
			expect(hook.url).toBe(`https://control.test/api/hooks/deploy/${token}`);
			expect(token.startsWith('ydh_')).toBe(true);
			const listed = core.deployRuntime.listHooks(principal, row());
			expect(listed).toHaveLength(1);
			expect(JSON.stringify(listed)).not.toContain(token);
			expect(listed[0]!.tokenHint).toBe(token.slice(-4));
			expect(JSON.stringify(opened.sqlite.query('SELECT * FROM deploy_hooks').all())).not.toContain(token);
		});

		test('a call redeploys a project without a git source', async () => {
			const before = row().productionDeploymentId;
			const result = await core.deployRuntime.trigger(token);
			expect(result.kind).toBe('redeploy');
			expect(row().productionDeploymentId).toBe(result.id);
			expect(result.id).not.toBe(before);
			const audit = core.ctx.db.select().from(auditLog).where(eq(auditLog.action, 'deploy_hook.trigger')).all();
			expect(audit.at(-1)!.result).toBe('ok');
			await expect(core.deployRuntime.trigger(token, { ref: 'main' })).rejects.toThrow(/no git source/);
		});

		test('calls are rate-limited per hook', async () => {
			let limited = false;
			for (let i = 0; i < DEPLOY_HOOK_LIMIT + 1; i++) {
				try {
					await core.deployRuntime.trigger(token);
				} catch (error) {
					if ((error as { status?: number }).status === 429) limited = true;
				}
			}
			expect(limited).toBe(true);
			clock += 61_000;
		});

		test('rotation invalidates the old URL, revocation the new one', async () => {
			const rotated = core.deployRuntime.rotateHook(principal, row(), hookId);
			await expect(core.deployRuntime.trigger(token)).rejects.toThrow(/not found/i);
			expect((await core.deployRuntime.trigger(rotated.token)).kind).toBe('redeploy');
			core.deployRuntime.revokeHook(principal, row(), hookId);
			await expect(core.deployRuntime.trigger(rotated.token)).rejects.toThrow(/not found/i);
			expect(core.deployRuntime.listHooks(principal, row())).toHaveLength(0);
		});

		test('a ref needs a git source, and garbage tokens are not found', async () => {
			expect(() => core.deployRuntime.createHook(principal, row(), { name: 'x', ref: 'main' })).toThrow(/git source/);
			await expect(core.deployRuntime.trigger('nope')).rejects.toThrow(/not found/i);
		});
	});
});

describe('pure helpers', () => {
	test('specDiff reports names, not values', () => {
		const base = workloadSpecSchema.parse({ runtime: 'process', env: { A: '1', B: '2' }, secrets: [{ name: 'S' }] });
		const next = workloadSpecSchema.parse({
			runtime: 'process',
			port: 4000,
			env: { A: '1', B: '3', C: '4' },
			secrets: [{ name: 'S', version: 2 }, { name: 'T' }],
		});
		const diff = specDiff(base, next);
		expect(diff.spec).toEqual([{ field: 'port', from: '3000', to: '4000' }]);
		expect(diff.env).toEqual({ added: ['C'], removed: [], changed: ['B'] });
		expect(diff.secrets).toEqual({ added: ['S', 'T'], removed: ['S'] });
		expect(JSON.stringify(diff)).not.toContain('"3"');
	});

	test('compareLink builds forge compare URLs', () => {
		expect(compareLink('https://github.com/acme/app.git', 'aaa', 'bbb')).toBe('https://github.com/acme/app/compare/aaa...bbb');
		expect(compareLink('git@gitlab.com:acme/app.git', 'aaa', 'bbb')).toBe('https://gitlab.com/acme/app/-/compare/aaa...bbb');
		expect(compareLink('https://user:pw@git.example.com/acme/app', 'a', 'b')).toBe('https://git.example.com/acme/app/compare/a...b');
		expect(compareLink('/srv/git/app', 'a', 'b')).toBeNull();
	});
});
