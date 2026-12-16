import { and, desc, eq, isNull } from 'drizzle-orm';
import { deployHooks, gitSources, projects } from '@yoal/db';
import {
	DEPLOY_HOOK_TOKEN_PREFIX,
	contentUrl,
	deployHookCreateSchema,
	healthCheckPathSchema,
	type DeployHookCreate,
	type DeployHookResult,
	type DeployHookSecretView,
	type DeployHookView,
	type HealthCheckResult,
	type Principal,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, NotFoundError, RateLimitError, ValidationError } from './errors.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import type { ProjectRow } from './projects.ts';
import { effectiveRuntime } from './runtime-tier.ts';
import { newId, randomToken, sha256Hex } from './util.ts';

type HookRow = typeof deployHooks.$inferSelect;

/** At most this many hook calls per hook per window; the rest answer 429 (D383). */
export const DEPLOY_HOOK_LIMIT = 6;
export const DEPLOY_HOOK_WINDOW_MS = 60_000;
/** A project holds at most this many live hooks. */
export const DEPLOY_HOOK_MAX = 20;
/** Health probes per project per window from "Test now" (D382). */
export const HEALTH_TEST_LIMIT = 10;
export const HEALTH_TEST_WINDOW_MS = 60_000;
/** The longest a "Test now" probe waits for an answer. */
export const HEALTH_TEST_TIMEOUT_MS = 10_000;

/** A ref as git accepts it, without anything a shell or URL could read differently. */
const REF_PATTERN = /^(?!.*\.\.)(?!\/)(?!.*\/$)[A-Za-z0-9._\/-]{1,255}$/;

/**
 * Deploy hooks (D383) and the health "Test now" probe (D382).
 *
 * A hook is a per-project URL, `POST /api/hooks/deploy/<token>`, that queues a git build (git
 * projects) or redeploys what production serves (every other project). The token is shown once,
 * stored as its sha256, and can be rotated or revoked; calls are rate-limited per hook and audited.
 */
export class DeployRuntimeService {
	readonly #calls = new Map<string, number[]>();

	constructor(private readonly ctx: CoreContext) {}

	// ------------------------------------------------------------------ hooks

	listHooks(principal: Principal, project: ProjectRow): DeployHookView[] {
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		return this.ctx.db
			.select()
			.from(deployHooks)
			.where(and(eq(deployHooks.projectId, project.id), isNull(deployHooks.revokedAt)))
			.orderBy(desc(deployHooks.createdAt))
			.all()
			.map((row) => this.view(row));
	}

	/** Mint a hook. Its token is in the result only; afterwards only its last four characters are kept. */
	createHook(principal: Principal, project: ProjectRow, input: DeployHookCreate): DeployHookSecretView {
		this.requireManage(principal, project);
		const parsed = deployHookCreateSchema.parse(input);
		if (parsed.ref !== undefined && !REF_PATTERN.test(parsed.ref)) throw new ValidationError(`"${parsed.ref}" is not a valid git ref.`);
		if (parsed.ref !== undefined && !this.gitSource(project))
			throw new ValidationError('Only projects with a git source build a ref. Leave the ref empty to redeploy.');
		const live = this.ctx.db
			.select({ id: deployHooks.id })
			.from(deployHooks)
			.where(and(eq(deployHooks.projectId, project.id), isNull(deployHooks.revokedAt)))
			.all();
		if (live.length >= DEPLOY_HOOK_MAX) throw new ConflictError(`A project can have at most ${DEPLOY_HOOK_MAX} deploy hooks. Revoke one first.`);
		const token = mintToken();
		const now = this.ctx.now();
		const row: HookRow = {
			id: newId('dhk_'),
			orgId: project.orgId,
			projectId: project.id,
			name: parsed.name,
			ref: parsed.ref ?? null,
			tokenHash: sha256Hex(token),
			tokenHint: token.slice(-4),
			createdBy: principal.userId,
			createdAt: now,
			rotatedAt: null,
			lastUsedAt: null,
			revokedAt: null,
		};
		this.ctx.db.insert(deployHooks).values(row).run();
		this.ctx.audit.record({
			principal,
			action: 'deploy_hook.create',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, hook: row.id, name: row.name, ref: row.ref },
			result: 'ok',
		});
		return { ...this.view(row), token, url: this.hookUrl(token) };
	}

	/** Replace a hook's token; the old URL stops working at once. */
	rotateHook(principal: Principal, project: ProjectRow, hookId: string): DeployHookSecretView {
		this.requireManage(principal, project);
		const row = this.requireHook(project, hookId);
		const token = mintToken();
		const now = this.ctx.now();
		this.ctx.db
			.update(deployHooks)
			.set({ tokenHash: sha256Hex(token), tokenHint: token.slice(-4), rotatedAt: now })
			.where(eq(deployHooks.id, row.id))
			.run();
		this.#calls.delete(row.id);
		this.ctx.audit.record({
			principal,
			action: 'deploy_hook.rotate',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, hook: row.id, name: row.name },
			result: 'ok',
		});
		return { ...this.view({ ...row, tokenHint: token.slice(-4), rotatedAt: now }), token, url: this.hookUrl(token) };
	}

	revokeHook(principal: Principal, project: ProjectRow, hookId: string): void {
		this.requireManage(principal, project);
		const row = this.requireHook(project, hookId);
		this.ctx.db.update(deployHooks).set({ revokedAt: this.ctx.now() }).where(eq(deployHooks.id, row.id)).run();
		this.#calls.delete(row.id);
		this.ctx.audit.record({
			principal,
			action: 'deploy_hook.revoke',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, hook: row.id, name: row.name },
			result: 'ok',
		});
	}

	/**
	 * A call to `POST /api/hooks/deploy/<token>`. An unknown or revoked token, or a deleted project,
	 * is "not found" (the caller learns nothing). `ref` builds that ref instead of the hook's own
	 * (git projects only).
	 */
	async trigger(token: string, options: { ref?: string | null } = {}): Promise<DeployHookResult> {
		if (!token.startsWith(DEPLOY_HOOK_TOKEN_PREFIX) || token.length > 128) throw new NotFoundError('Deploy hook');
		const row = this.ctx.db
			.select()
			.from(deployHooks)
			.where(and(eq(deployHooks.tokenHash, sha256Hex(token)), isNull(deployHooks.revokedAt)))
			.get();
		if (!row) throw new NotFoundError('Deploy hook');
		const project = this.ctx.db.select().from(projects).where(eq(projects.id, row.projectId)).get() as ProjectRow | undefined;
		if (!project || project.deletedAt) throw new NotFoundError('Deploy hook');
		const now = this.ctx.now();
		if (!this.allow(row.id, now, DEPLOY_HOOK_LIMIT, DEPLOY_HOOK_WINDOW_MS)) {
			this.recordCall(project, row, 'error', { error: 'rate_limited' });
			throw new RateLimitError(`This deploy hook was called more than ${DEPLOY_HOOK_LIMIT} times in a minute. Try again shortly.`);
		}
		const requestedRef = options.ref?.trim() || null;
		if (requestedRef !== null && !REF_PATTERN.test(requestedRef)) throw new ValidationError(`"${requestedRef}" is not a valid git ref.`);
		const principal = buildSystemPrincipal('system:deploy-hook', project.orgId, {
			actingFor: { kind: 'user', id: row.createdBy },
			credential: 'system',
		});
		this.ctx.db.update(deployHooks).set({ lastUsedAt: now }).where(eq(deployHooks.id, row.id)).run();
		const source = this.gitSource(project);
		try {
			if (source) {
				const ref = requestedRef ?? row.ref ?? undefined;
				const build = this.ctx.builds.enqueue(principal, project, {
					...(ref ? { ref } : {}),
					promote: true,
					message: `Deploy hook "${row.name}"`,
				});
				this.recordCall(project, row, 'ok', { kind: 'build', build: build.id, ref: build.ref });
				return { kind: 'build', id: build.id, ref: build.ref };
			}
			if (requestedRef !== null)
				throw new ValidationError('This project has no git source, so a hook redeploys it and cannot build a ref.');
			if (effectiveRuntime(project) === 'function' && !project.productionDeploymentId)
				throw new ConflictError('Deploy the function once before using a deploy hook.');
			const deployment = await this.ctx.deployments.redeploy(principal, project, {
				message: `Deploy hook "${row.name}"`,
			});
			this.recordCall(project, row, 'ok', { kind: 'redeploy', deployment: deployment.id });
			return { kind: 'redeploy', id: deployment.id, ref: null };
		} catch (error) {
			this.recordCall(project, row, 'error', { error: error instanceof Error ? error.message.slice(0, 300) : String(error) });
			throw error;
		}
	}

	hookUrl(token: string): string {
		return `${this.ctx.config.platformOrigin.replace(/\/+$/, '')}/api/hooks/deploy/${token}`;
	}

	private recordCall(project: ProjectRow, row: HookRow, result: 'ok' | 'error', args: Record<string, unknown>): void {
		this.ctx.audit.record({
			action: 'deploy_hook.trigger',
			resource: 'project',
			resourceId: project.id,
			orgId: project.orgId,
			args: { project: project.slug, hook: row.id, name: row.name, ...args },
			result,
		});
	}

	private requireManage(principal: Principal, project: ProjectRow): void {
		// Minting a hook hands out the power to build and deploy, so it needs both.
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		this.ctx.iam.require(principal, 'deployment:create', { type: 'project', id: project.id });
	}

	private requireHook(project: ProjectRow, hookId: string): HookRow {
		const row = this.ctx.db
			.select()
			.from(deployHooks)
			.where(and(eq(deployHooks.id, hookId), eq(deployHooks.projectId, project.id), isNull(deployHooks.revokedAt)))
			.get();
		if (!row) throw new NotFoundError('Deploy hook');
		return row;
	}

	private gitSource(project: ProjectRow) {
		return this.ctx.db.select({ id: gitSources.id }).from(gitSources).where(eq(gitSources.projectId, project.id)).get() ?? null;
	}

	private view(row: HookRow): DeployHookView {
		const iso = (value: number | null) => (value === null ? null : new Date(value).toISOString());
		return {
			id: row.id,
			name: row.name,
			ref: row.ref,
			tokenHint: row.tokenHint,
			createdAt: new Date(row.createdAt).toISOString(),
			rotatedAt: iso(row.rotatedAt),
			lastUsedAt: iso(row.lastUsedAt),
			revokedAt: iso(row.revokedAt),
		};
	}

	/** Sliding-window limiter, in process (one control plane serves hooks at a time, D5). */
	private allow(key: string, now: number, limit: number, windowMs: number): boolean {
		const recent = (this.#calls.get(key) ?? []).filter((at) => now - at < windowMs);
		if (recent.length >= limit) {
			this.#calls.set(key, recent);
			return false;
		}
		recent.push(now);
		this.#calls.set(key, recent);
		return true;
	}

	// ------------------------------------------------------------------ health "Test now" (D382)

	/**
	 * Request the app's health path through the platform route, as a visitor would reach it, and
	 * report the status and latency. A protected environment answers its sign-in (a redirect or
	 * 401) rather than the app, and the result says so. Never follows a redirect.
	 */
	async testHealth(
		principal: Principal,
		project: ProjectRow,
		input: { path?: string; environment?: string } = {},
		fetcher: typeof fetch = this.ctx.config.healthFetch ?? fetch,
	): Promise<HealthCheckResult> {
		this.ctx.iam.require(principal, 'deployment:read', { type: 'project', id: project.id });
		const runtime = effectiveRuntime(project);
		if (runtime === 'static') throw new ValidationError('Static sites have no health check.');
		const spec = this.ctx.workloads.projectSpec(project);
		if (spec?.ingress === 'none') throw new ValidationError('Workers take no traffic, so there is no health path to call.');
		const path = healthCheckPathSchema.parse(input.path?.trim() || spec?.readinessPath || spec?.healthPath || '/');
		const now = this.ctx.now();
		if (!this.allow(`health:${project.id}`, now, HEALTH_TEST_LIMIT, HEALTH_TEST_WINDOW_MS))
			throw new RateLimitError('Too many health checks for this project in the last minute. Try again shortly.');
		const environment = input.environment ? this.ctx.environments.requireRow(project, input.environment) : null;
		const host = this.ctx.environments.hostFor(project, environment);
		const url = `${contentUrl(this.ctx.config.platformOrigin, host).replace(/\/+$/, '')}${path}`;
		const access = environment && !environment.isProduction ? environment.access : project.productionAccess;
		const started = performance.now();
		const checkedAt = new Date(now).toISOString();
		const timeoutMs = Math.min(HEALTH_TEST_TIMEOUT_MS, (spec?.healthTimeoutSeconds ?? 10) * 1000);
		try {
			const response = await fetcher(url, {
				method: 'GET',
				redirect: 'manual',
				headers: { 'user-agent': 'yoal-health-check/1', accept: '*/*' },
				signal: AbortSignal.timeout(timeoutMs),
			});
			const latencyMs = Math.round(performance.now() - started);
			await response.body?.cancel().catch(() => undefined);
			const status = response.status;
			const protectedAnswer = access !== 'public' && (status === 401 || (status >= 300 && status < 400));
			return {
				url,
				path,
				status,
				// The same rule the agent uses for a new copy: 2xx and 3xx are healthy.
				ok: status >= 200 && status < 400 && !protectedAnswer,
				latencyMs,
				message: protectedAnswer
					? `This environment is protected (${access}), so the platform answered its sign-in instead of the app.`
					: status >= 500
						? 'The app answered with a server error.'
						: status >= 400
							? 'The app answered, but not with a success status.'
							: null,
				checkedAt,
			};
		} catch (error) {
			const latencyMs = Math.round(performance.now() - started);
			const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
			return {
				url,
				path,
				status: null,
				ok: false,
				latencyMs,
				message: timedOut
					? `No answer within ${Math.round(timeoutMs / 1000)} s.`
					: `The request failed: ${error instanceof Error ? error.message : String(error)}`,
				checkedAt,
			};
		}
	}
}

function mintToken(): string {
	return `${DEPLOY_HOOK_TOKEN_PREFIX}${randomToken(32)}`;
}
