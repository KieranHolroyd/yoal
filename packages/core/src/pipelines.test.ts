import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import type { PipelineClaimRequestInput, PipelineJobClaim, PipelineResolveClaim, Principal } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { PIPELINE_LEASE_MS } from './pipeline-engine.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-pipelines-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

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
	},
});

const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const deployer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'deployer' });
const engine = core.pipelines.engine;
const WEBHOOK_SECRET = 'webhook-secret-0123456789';
let counter = 0;
let nodeId = '';

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	clock = Date.now();
	for (const table of ['pipeline_triggers', 'pipeline_runs', 'pipeline_jobs', 'pipeline_steps', 'pipeline_log_lines'])
		opened.sqlite.run(`DELETE FROM ${table}`);
	if (!nodeId) {
		const node = core.nodes.join({ token: core.nodes.createJoinToken(owner, 'builder').token, name: 'builder' });
		core.nodes.setBuilder(owner, node.nodeId, true);
		nodeId = node.nodeId;
	}
});

function repo(name = `app-${++counter}`) {
	return core.pipelines.createRepository(owner, {
		name,
		cloneUrl: 'https://github.com/acme/app.git',
		provider: 'github',
		defaultBranch: 'main',
		webhookSecret: WEBHOOK_SECRET,
	});
}

const labels: PipelineClaimRequestInput = { labels: ['linux', 'x64'], capacity: 1, isolation: 'sandbox' };

/** Dispatch an inline workflow and play the build node's resolve step. */
async function dispatchInline(name: string, yaml: string, inputs: Record<string, string | number | boolean> = {}) {
	const trigger = core.pipelines.dispatch(owner, name, { workflowText: yaml, ref: 'main', inputs });
	const claim = (await engine.claim(nodeId, labels)) as PipelineResolveClaim;
	expect(claim.kind).toBe('resolve');
	expect(claim.triggerId).toBe(trigger.id);
	const runIds = engine.resolveTrigger(engine.authenticateTrigger(claim.token), {
		sha: 'a'.repeat(40),
		commitMessage: 'Ship it\n\nbody',
		files: [],
	});
	return { trigger, runIds };
}

async function claimJob(request: PipelineClaimRequestInput = labels): Promise<PipelineJobClaim | null> {
	const claim = await engine.claim(nodeId, request);
	if (claim && claim.kind !== 'job') throw new Error(`expected a job, got ${claim.kind}`);
	return claim as PipelineJobClaim | null;
}

function finish(claim: PipelineJobClaim, conclusion: 'success' | 'failure' = 'success', outputs: Record<string, string> = {}) {
	engine.complete(engine.authenticateJob(claim.token), { conclusion, outputs });
}

describe('runs', () => {
	test('a dispatched DAG runs in order and passes outputs through needs', async () => {
		const r = repo();
		const { runIds } = await dispatchInline(
			r.name,
			`
name: ci
on: workflow_dispatch
jobs:
  build:
    runs-on: linux
    outputs:
      version: \${{ steps.v.outputs.version }}
    steps:
      - id: v
        run: echo "version=1.2.3" >> "$YOAL_OUTPUT"
  deploy:
    needs: build
    runs-on: [self-hosted, linux]
    steps:
      - run: echo deploying \${{ needs.build.outputs.version }}
`,
		);
		expect(runIds).toHaveLength(1);
		let run = await core.pipelines.getRun(owner, r.name, runIds[0]!);
		expect(run.number).toBe(1);
		expect(run.title).toBe('Ship it');
		expect(run.jobs.map((job) => [job.key, job.status])).toEqual([
			['build', 'queued'],
			['deploy', 'pending'],
		]);

		const build = (await claimJob())!;
		expect(build.job.key).toBe('build');
		expect(build.context.yoal.sha).toBe('a'.repeat(40));
		expect(await claimJob()).toBeNull(); // deploy waits for build
		// A runner clock a day ahead is stored at most 5 minutes in the future (docs/LOGS.md §4).
		engine.appendLogs(engine.authenticateJob(build.token), { lines: [{ step: 0, stream: 'stdout', text: 'hello', ts: clock + 86_400_000 }] });
		engine.reportStep(engine.authenticateJob(build.token), 0, { status: 'completed', conclusion: 'success' });
		finish(build, 'success', { version: '1.2.3' });

		const deploy = (await claimJob())!;
		expect(deploy.job.key).toBe('deploy');
		expect(deploy.context.needs?.build).toEqual({ result: 'success', outputs: { version: '1.2.3' } });
		finish(deploy);

		run = await core.pipelines.getRun(owner, r.name, '#1');
		expect(run.status).toBe('completed');
		expect(run.conclusion).toBe('success');
		// The run is mirrored as an activity with its jobs as steps (D315).
		const activity = core.inbox.activities.forSource(owner, 'pipeline', `${run.id}:1`)!;
		expect(activity).toMatchObject({
			status: 'succeeded',
			title: `${r.name} · ci #1`,
			progress: { done: 2, total: 2, failed: 0 },
			href: `/pipelines/${r.name}/runs/1`,
		});
		expect(activity.steps?.map((step) => [step.label, step.state])).toEqual([
			['build', 'done'],
			['deploy', 'done'],
		]);
		const logs = core.pipelines.jobLogs(owner, r.name, run.id, run.jobs[0]!.id);
		expect(logs.lines.map((line) => line.text)).toEqual(['hello']);
		expect(logs.lines[0]!.ts).toBeLessThanOrEqual(clock + 5 * 60_000);
		expect(logs.complete).toBe(true);
		// The token keeps accepting a final log flush, but not new work.
		expect(() => engine.authenticateJob(build.token)).toThrow();
		expect(engine.authenticateJob(build.token, { allowCompleted: true }).id).toBe(build.jobId);
	});

	test('a lapsed lease fails the job', async () => {
		const r = repo();
		const { runIds } = await dispatchInline(r.name, `on: workflow_dispatch\njobs:\n  a: { runs-on: linux, steps: [{ run: sleep 1 }] }\n`);
		const job = (await claimJob())!;
		expect(engine.heartbeat(engine.authenticateJob(job.token)).cancelled).toBe(false);
		clock += PIPELINE_LEASE_MS + 1;
		engine.recoverExpiredLeases();
		const run = await core.pipelines.getRun(owner, r.name, runIds[0]!);
		expect(run.jobs[0]!.error).toContain('stopped responding');
		expect(run.conclusion).toBe('failure');
	});
});

describe('environments and secrets', () => {
	test('secrets are delivered by name; environment secrets override and need approval', async () => {
		const r = repo();
		core.pipelines.setSecret(owner, r.name, 'TOKEN', { value: 'repo-token' });
		core.pipelines.setSecret(owner, r.name, 'TOKEN', { value: 'prod-token', environment: 'production' });
		core.pipelines.setEnvironment(owner, r.name, 'production', { allowedRefs: ['refs/heads/main'], requireApproval: true });
		expect(() => core.pipelines.setEnvironment(deployer, r.name, 'production', { allowedRefs: [], requireApproval: false })).toThrow();
		const { runIds } = await dispatchInline(
			r.name,
			`
on: workflow_dispatch
jobs:
  test: { runs-on: linux, steps: [{ run: echo }] }
  ship: { runs-on: linux, environment: production, steps: [{ run: echo }] }
`,
		);
		const test1 = (await claimJob())!;
		expect(test1.secretNames).toEqual(['TOKEN']);
		expect(await engine.secrets(engine.authenticateJob(test1.token))).toEqual({ TOKEN: 'repo-token' });
		finish(test1);
		expect(await claimJob()).toBeNull(); // waiting for approval
		let run = await core.pipelines.getRun(owner, r.name, runIds[0]!);
		const ship = run.jobs.find((job) => job.key === 'ship')!;
		expect(ship.status).toBe('waiting');
		await expect(core.pipelines.approveJob(deployer, r.name, run.id, ship.id, true)).rejects.toThrow('pipeline:approve');
		await core.pipelines.approveJob(owner, r.name, run.id, ship.id, true);
		const claim = (await claimJob())!;
		expect(await engine.secrets(engine.authenticateJob(claim.token))).toEqual({ TOKEN: 'prod-token' });
		finish(claim);
		run = await core.pipelines.getRun(owner, r.name, runIds[0]!);
		expect(run.conclusion).toBe('success');
		expect(core.pipelines.listSecrets(owner, r.name).map((s) => `${s.environment ?? '-'}:${s.name}`)).toEqual([
			'-:TOKEN',
			'production:TOKEN',
		]);
	});
});

describe('inline workflows', () => {
	test('run untrusted unless an owner or admin dispatches them from a human session', async () => {
		const r = repo();
		core.pipelines.setSecret(owner, r.name, 'TOKEN', { value: 'x' });
		const yaml = 'on: workflow_dispatch\njobs:\n  a: { runs-on: linux, steps: [{ run: echo }] }\n';
		const mcp = buildPrincipal({ kind: 'mcp', userId: 'user_1', orgId: 'org_1', role: 'owner' });
		for (const [who, expected] of [
			[deployer, 'untrusted'],
			[mcp, 'untrusted'],
			[owner, 'trusted'],
		] as const) {
			core.pipelines.dispatch(who, r.name, { workflowText: yaml, ref: 'main', inputs: {} });
			const claim = (await engine.claim(nodeId, labels)) as PipelineResolveClaim;
			engine.resolveTrigger(engine.authenticateTrigger(claim.token), { sha: 'd'.repeat(40), files: [] });
			const job = (await claimJob())!;
			expect([who.kind, who.role, job.trust]).toEqual([who.kind, who.role, expected]);
			expect(job.secretNames).toEqual(expected === 'trusted' ? ['TOKEN'] : []);
			finish(job);
		}
	});
});

describe('webhooks', () => {
	function sign(body: string) {
		return `sha256=${createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex')}`;
	}

	test('a pull request from a fork is untrusted: no secrets, no deploys', async () => {
		const r = repo();
		core.pipelines.setSecret(owner, r.name, 'TOKEN', { value: 'x' });
		const body = JSON.stringify({
			action: 'opened',
			number: 7,
			pull_request: {
				title: 'Add thing',
				head: { sha: 'c'.repeat(40), ref: 'feature', repo: { full_name: 'evil/app' } },
				base: { ref: 'main', repo: { full_name: 'acme/app' } },
			},
			sender: { login: 'evil' },
		});
		await core.pipelines.handleGithubWebhook(r.id, body, sign(body), 'pull_request');
		const claim = (await engine.claim(nodeId, labels)) as PipelineResolveClaim;
		expect(claim.ref).toBe('refs/pull/7/head');
		engine.resolveTrigger(engine.authenticateTrigger(claim.token), {
			sha: 'c'.repeat(40),
			files: [{ path: '.yoal/workflows/ci.yml', content: 'on: pull_request\njobs:\n  a: { runs-on: linux, steps: [{ run: echo }] }\n' }],
		});
		const job = (await claimJob())!;
		expect(job.trust).toBe('untrusted');
		expect(job.secretNames).toEqual([]);
		expect(await engine.secrets(engine.authenticateJob(job.token))).toEqual({});
		await expect(engine.startDeploy(engine.authenticateJob(job.token), { project: 'x', archive: true, promote: false })).rejects.toThrow(
			'Untrusted',
		);
	});
});

describe('OIDC ID tokens (W9)', () => {
	test('trusted jobs get a ring-signed ES256 token that verifies against the JWKS; untrusted get none', async () => {
		const { createPublicKey, verify } = await import('node:crypto');
		const r = repo();
		await dispatchInline(r.name, 'on: workflow_dispatch\njobs:\n  deploy: { runs-on: linux, environment: prod, steps: [{ run: echo }] }\n');
		const job = (await claimJob())!;
		const { token } = engine.mintOidcToken(engine.authenticateJob(job.token), 'sts.amazonaws.com');
		const [headerPart, body, signature] = token.split('.');
		const header = JSON.parse(Buffer.from(headerPart!, 'base64url').toString()) as { alg: string; kid: string };
		const active = await core.ctx.signingKeys.active('oidc');
		expect(header).toMatchObject({ alg: 'ES256', kid: active.kid });

		const key = createPublicKey({ key: engine.oidc.jwks().keys.find((candidate) => candidate.kid === active.kid) as never, format: 'jwk' });
		expect(verify('sha256', Buffer.from(`${headerPart}.${body}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature!, 'base64url'))).toBe(
			true,
		);
		const claims = JSON.parse(Buffer.from(body!, 'base64url').toString());
		expect(claims.iss).toBe('https://control.test/api/pipeline/oidc');
		expect(claims.aud).toBe('sts.amazonaws.com');
		expect(claims.sub).toBe(`repo:org_1/${r.name}:environment:prod`);

		// The ring verifies the path-based issuer, and both public JWKS documents publish the kid.
		await expect(
			core.ctx.signingKeys.verify('oidc', token, { issuer: 'https://control.test/api/pipeline/oidc' }),
		).resolves.toMatchObject({ iss: 'https://control.test/api/pipeline/oidc', sub: `repo:org_1/${r.name}:environment:prod` });
		expect(core.ctx.signingKeys.jwks('oidc').map((entry) => entry.kid)).toContain(active.kid);
		expect(core.ctx.signingKeys.jwksAll().keys.map((entry) => entry.kid)).toContain(active.kid);
		expect(engine.oidc.jwks().keys.map((entry) => entry.kid)).toContain(active.kid);
		expect(engine.oidc.discovery().jwks_uri).toBe('https://control.test/api/pipeline/oidc/jwks');
		finish(job);

		core.pipelines.dispatch(deployer, r.name, { workflowText: 'on: workflow_dispatch\njobs:\n  a: { runs-on: linux, steps: [{ run: echo }] }\n', inputs: {} });
		const resolve = (await engine.claim(nodeId, labels)) as PipelineResolveClaim;
		engine.resolveTrigger(engine.authenticateTrigger(resolve.token), { sha: 'e'.repeat(40), files: [] });
		const untrusted = (await claimJob())!;
		expect(() => engine.mintOidcToken(engine.authenticateJob(untrusted.token), undefined)).toThrow('Untrusted');
		finish(untrusted);
	});
});

describe('per-repository pipeline service accounts (IAM §7.2)', () => {
	/** The organization row is normally written by Better Auth; this suite has no auth tables. */
	function ensureOrg(suffix: string) {
		opened.sqlite.run(
			'CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT)',
		);
		opened.sqlite.run(
			"INSERT OR REPLACE INTO organization (id, name, slug, createdAt) VALUES ('org_1', 'Acme', ?, '2026-01-01T00:00:00.000Z')",
			[`acme-${suffix}`],
		);
	}

	async function project(slug: string) {
		await core.projects.create(owner, {
			name: slug,
			slug,
			runtime: 'static',
			placement: 'edge',
			productionAccess: 'public',
			previewAccess: 'platform',
		});
		return core.projects.requireRow(owner, slug);
	}

	async function deployJob(repositoryName: string) {
		const { runIds } = await dispatchInline(
			repositoryName,
			'on: workflow_dispatch\njobs:\n  deploy: { runs-on: linux, steps: [{ run: echo }] }\n',
		);
		return { job: (await claimJob())!, runId: runIds[0]! };
	}

	test('a project that is not a deploy target is denied even though the run is trusted', async () => {
		ensureOrg('unlinked');
		const r = repo();
		const linked = await project(`linked-${++counter}`);
		const unlinked = await project(`unlinked-${++counter}`);
		core.pipelines.linkProject(owner, r.name, linked.slug, { environment: null });
		const { job } = await deployJob(r.name);
		const serviceAccountId = core.pipelines.requireRepository(owner, r.name).serviceAccountId!;
		const account: Principal = {
			kind: 'serviceAccount',
			userId: serviceAccountId,
			orgId: 'org_1',
			role: 'viewer',
			permissions: new Set(),
		};
		expect(core.ctx.iam.can(account, 'deployment:create', { type: 'project', id: linked.id })).toBe(true);
		expect(core.ctx.iam.can(account, 'deployment:create', { type: 'project', id: unlinked.id })).toBe(false);

		await expect(
			engine.startDeploy(engine.authenticateJob(job.token), { project: unlinked.slug, archive: true, promote: false }),
		).rejects.toThrow(/not linked/);
	});
});
