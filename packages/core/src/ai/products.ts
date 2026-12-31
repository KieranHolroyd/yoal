import { and, desc, eq, getTableColumns, or, sql } from 'drizzle-orm';
import {
	AI_JOB_ID_PREFIX,
	AI_POLICY_ID_PREFIX,
	AI_UPLOAD_RULE_ID_PREFIX,
	AI_UPLOAD_RUN_ID_PREFIX,
	aiJobCreateSchema,
	aiPolicyCreateSchema,
	aiPolicyModerationSchema,
	aiPolicyUpdateSchema,
	aiUploadRuleCreateSchema,
	aiUploadRuleUpdateSchema,
	parseAiObjectUri,
	type AiGatewayPolicy,
	type AiJobCreateInput,
	type AiJobInputItem,
	type AiJobStatus,
	type AiJobTask,
	type AiJobView,
	type AiLoggingMode,
	type AiPolicyCreateInput,
	type AiPolicyModeration,
	type AiPolicyScope,
	type AiPolicyUpdateInput,
	type AiPolicyView,
	type AiUploadAction,
	type AiUploadRuleCreateInput,
	type AiUploadRuleUpdateInput,
	type AiUploadRuleView,
	type AiUploadRunView,
	type Principal,
} from '@yoal/contracts';
import { aiJobs, aiPolicies, aiUploadRules, aiUploadRuns } from '@yoal/db';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from '../errors.ts';
import { newId, parseJson } from '../util.ts';

const DEFAULT_MODERATION: AiPolicyModeration = {
	input: 'off',
	output: 'off',
	model: 'yoal/nsfw',
	threshold: 0.7,
};

/**
 * Effective policy from one org's policy rows (nearest wins: key → project → org, AI17).
 * `rows` must be ordered by `updatedAt` descending, as `effectivePolicyForKey` loads them. Pure, so
 * a caller that resolves many keys can load the rows once and reuse them.
 */
export function effectivePolicyFromRows(
	rows: Array<typeof aiPolicies.$inferSelect>,
	projectId: string | null,
	keyId: string,
): AiGatewayPolicy | undefined {
	if (rows.length === 0) return undefined;

	const orgPol = rows.find((r) => r.scope === 'org');
	const projPol = projectId ? rows.find((r) => r.scope === 'project' && r.targetId === projectId) : undefined;
	const keyPol = rows.find((r) => r.scope === 'key' && r.targetId === keyId);
	const chain = [orgPol, projPol, keyPol].filter((p): p is typeof aiPolicies.$inferSelect => Boolean(p));
	if (chain.length === 0) return undefined;

	let moderation: AiPolicyModeration = { ...DEFAULT_MODERATION };
	let logging: AiLoggingMode = 'off';
	let maxImages = 10;
	let maxPdfPages = 50;

	for (const pol of chain) {
		const m = parseJson<AiPolicyModeration>(pol.moderationJson, DEFAULT_MODERATION);
		moderation = { ...moderation, ...m };
		logging = pol.logging as AiLoggingMode;
		maxImages = pol.maxImages;
		maxPdfPages = pol.maxPdfPages;
	}
	return { moderation, logging, maxImages, maxPdfPages };
}

export interface AiJobItemInvoker {
	(item: {
		orgId: string;
		projectId?: string | null;
		task: AiJobTask;
		model: string;
		input: AiJobInputItem;
		options: { maxPages?: number; threshold?: number; labels?: string[] };
	}): Promise<Record<string, unknown>>;
}

export interface AiUploadStorageOps {
	getObjectBytes(
		storageId: string,
		bucket: string,
		key: string,
	): Promise<{ bytes: Uint8Array; mime: string; etag?: string | null }>;
	putObjectJson(storageId: string, bucket: string, key: string, payload: Record<string, unknown>): Promise<void>;
	tagObject?(storageId: string, bucket: string, key: string, tags: Record<string, string>): Promise<void>;
	/** Refuses when the object is no longer the one with `etag`: only what was checked may move. */
	moveObject(storageId: string, bucket: string, fromKey: string, toKey: string, etag?: string | null): Promise<void>;
}

/** Results one job may hold. Past it the job stops, with what it has. */
const MAX_JOB_RESULT_BYTES = 16 * 1024 * 1024;

/** Every job column but the two big ones, for lists. */
const { inputsJson: _inputs, resultsJsonl: _results, ...jobListColumns } = getTableColumns(aiJobs);
const resultsBytes = sql<number>`coalesce(length(cast(${aiJobs.resultsJsonl} as blob)), 0)`;

/**
 * AI Reading & Moderation Products (docs/AI.md Phase N4):
 *  - Policies (`aip_`, AI17): org/project/key moderation + logging + size caps (nearest-wins)
 *  - Async AI batch jobs (`/v1/jobs`, `aij_`, AI23): JSONL results with durable progress
 *  - Storage-event AI upload rules (`aiur_`, AI24): sidecar, tags, quarantine or staging→approve promotion
 */
export class AiProductService {
	constructor(private readonly ctx: CoreContext) {}

	private assertFeatureEnabled(): void {
		if (!featureEnabled(this.ctx.config, 'AI')) {
			throw new CoreError('AI_DISABLED', 'AI is disabled on this platform (YOAL_FEATURE_AI=0).', 503);
		}
	}

	// ---------------------------------------------------------------- Policies (AI17)

	listPolicies(principal: Principal): AiPolicyView[] {
		this.ctx.iam.require(principal, 'aiPolicy:read', { type: 'org' });
		const rows = this.ctx.db
			.select()
			.from(aiPolicies)
			.where(eq(aiPolicies.orgId, principal.orgId))
			.orderBy(desc(aiPolicies.createdAt))
			.all();
		return rows.map((row) => this.toPolicyView(row));
	}

	createPolicy(principal: Principal, raw: AiPolicyCreateInput): AiPolicyView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });

		const input = aiPolicyCreateSchema.parse(raw);
		if (input.scope !== 'org' && !input.targetId) {
			throw new ValidationError(`Policy scope "${input.scope}" requires targetId.`);
		}
		const targetId = input.scope === 'org' ? null : (input.targetId ?? null);
		const moderation = aiPolicyModerationSchema.parse(input.moderation ?? {});
		const id = `${AI_POLICY_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = this.ctx.now();

		this.ctx.db
			.insert(aiPolicies)
			.values({
				id,
				orgId: principal.orgId,
				name: input.name,
				scope: input.scope,
				targetId,
				moderationJson: JSON.stringify(moderation),
				logging: input.logging,
				maxRequestBytes: input.maxRequestBytes,
				maxImages: input.maxImages,
				maxPdfPages: input.maxPdfPages,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.policy.create',
			resource: 'aiPolicy',
			resourceId: id,
			args: { name: input.name, scope: input.scope, targetId, moderationInput: moderation.input, logging: input.logging },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toPolicyView(this.requirePolicyRow(principal.orgId, id));
	}

	updatePolicy(principal: Principal, id: string, raw: AiPolicyUpdateInput): AiPolicyView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });

		const row = this.requirePolicyRow(principal.orgId, id);
		const input = aiPolicyUpdateSchema.parse(raw);
		const prevMod = parseJson<AiPolicyModeration>(row.moderationJson, DEFAULT_MODERATION);
		const nextMod = input.moderation ? aiPolicyModerationSchema.parse({ ...prevMod, ...input.moderation }) : prevMod;
		const now = this.ctx.now();

		this.ctx.db
			.update(aiPolicies)
			.set({
				name: input.name ?? row.name,
				moderationJson: JSON.stringify(nextMod),
				logging: input.logging ?? row.logging,
				maxRequestBytes: input.maxRequestBytes ?? row.maxRequestBytes,
				maxImages: input.maxImages ?? row.maxImages,
				maxPdfPages: input.maxPdfPages ?? row.maxPdfPages,
				updatedAt: now,
			})
			.where(eq(aiPolicies.id, row.id))
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.policy.update',
			resource: 'aiPolicy',
			resourceId: row.id,
			args: { name: input.name ?? row.name, moderationInput: nextMod.input, logging: input.logging ?? row.logging },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toPolicyView(this.requirePolicyRow(principal.orgId, row.id));
	}

	deletePolicy(principal: Principal, id: string): void {
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });
		const row = this.requirePolicyRow(principal.orgId, id);
		this.ctx.db.delete(aiPolicies).where(eq(aiPolicies.id, row.id)).run();
		this.ctx.audit.record({
			principal,
			action: 'ai.policy.delete',
			resource: 'aiPolicy',
			resourceId: row.id,
			args: { name: row.name },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);
	}

	/**
	 * Resolve effective policy for a gateway key (nearest wins: key → project → org, AI17).
	 * Called when projecting `desiredState.aiGateway` to ingress nodes.
	 */
	effectivePolicyForKey(orgId: string, projectId: string | null, keyId: string): AiGatewayPolicy | undefined {
		const rows = this.ctx.db
			.select()
			.from(aiPolicies)
			.where(eq(aiPolicies.orgId, orgId))
			.orderBy(desc(aiPolicies.updatedAt))
			.all();
		return effectivePolicyFromRows(rows, projectId, keyId);
	}

	// ---------------------------------------------------------------- Async AI Jobs (AI23)

	listJobs(principal: Principal, limit = 50): AiJobView[] {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const rows = this.ctx.db
			.select({ ...jobListColumns, resultsBytes })
			.from(aiJobs)
			.where(eq(aiJobs.orgId, principal.orgId))
			.orderBy(desc(aiJobs.createdAt))
			.limit(Math.min(Math.max(limit, 1), 200))
			.all();
		return rows.map((row) => this.toJobView({ ...row, resultsJsonl: null }));
	}

	getJob(principal: Principal, id: string): AiJobView {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		return this.toJobView(this.requireJobRow(principal.orgId, id));
	}

	createJob(principal: Principal, raw: AiJobCreateInput): AiJobView {
		this.assertFeatureEnabled();
		const input = aiJobCreateSchema.parse(raw);
		// By model, so an AI key limited to some models can start jobs on those and no others.
		this.ctx.iam.require(principal, 'ai:invoke', { type: 'aiModel', id: input.model });
		this.assertJobObjects(principal, input);
		const id = `${AI_JOB_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = this.ctx.now();

		this.ctx.db
			.insert(aiJobs)
			.values({
				id,
				orgId: principal.orgId,
				projectId: input.projectId ?? null,
				task: input.task,
				model: input.model,
				inputsJson: JSON.stringify(input.inputs),
				optionsJson: JSON.stringify(input.options),
				outputPrefix: input.outputPrefix ?? null,
				status: 'queued',
				totalItems: input.inputs.length,
				completedItems: 0,
				failedItems: 0,
				resultsJsonl: null,
				error: null,
				createdBy: principal.userId,
				createdAt: now,
				startedAt: null,
				finishedAt: null,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.job.create',
			resource: 'aiServer',
			resourceId: id,
			args: { task: input.task, model: input.model, totalItems: input.inputs.length },
			result: 'ok',
		});
		this.ctx.ai.work.wake();

		return this.toJobView(this.requireJobRow(principal.orgId, id));
	}

	cancelJob(principal: Principal, id: string): AiJobView {
		const row = this.requireJobRow(principal.orgId, id);
		this.ctx.iam.require(principal, 'ai:invoke', { type: 'aiModel', id: row.model });
		if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
			return this.toJobView(row);
		}
		const now = this.ctx.now();
		this.ctx.db
			.update(aiJobs)
			.set({ status: 'cancelled', finishedAt: now })
			.where(eq(aiJobs.id, row.id))
			.run();
		return this.toJobView(this.requireJobRow(principal.orgId, row.id));
	}

	/**
	 * The job runs later, without the person who asked for it, so what it may read and write is
	 * checked now.
	 */
	private assertJobObjects(principal: Principal, input: { inputs: AiJobInputItem[]; outputPrefix?: string | null }): void {
		const checked = new Set<string>();
		const check = (uri: string, permission: 'storage:read' | 'storage:update', needsKey: boolean) => {
			const at = parseAiObjectUri(uri);
			if (!at || (needsKey && !at.key))
				throw new ValidationError(
					`"${uri}" is not an object address. Use yoal://<storage>/<bucket>/${needsKey ? '<key>' : '<prefix>'}.`,
				);
			if (checked.has(`${permission} ${at.storage}`)) return;
			const row = this.ctx.storage.requireRow(principal, at.storage);
			this.ctx.storage.requireStoragePermission(principal, permission, row);
			checked.add(`${permission} ${at.storage}`);
		};
		for (const item of input.inputs) if (item.object) check(item.object, 'storage:read', true);
		if (input.outputPrefix) check(input.outputPrefix, 'storage:update', false);
	}

	/**
	 * Run one job, item by item, into JSON lines (AI23). `AiWorkRunner` calls it with the gateway as
	 * `invoker`. Each result is stored as it comes, so a job the last process left `running` goes on
	 * where it stopped, and a cancelled one keeps what it had.
	 */
	async executeJob(jobId: string, invoker: AiJobItemInvoker): Promise<AiJobView> {
		const row = this.ctx.db.select().from(aiJobs).where(eq(aiJobs.id, jobId)).get();
		if (!row) throw new NotFoundError(`AI job "${jobId}"`);
		if (row.status !== 'queued' && row.status !== 'running') return this.toJobView(row);

		this.ctx.db
			.update(aiJobs)
			.set({ status: 'running', startedAt: row.startedAt ?? this.ctx.now() })
			.where(eq(aiJobs.id, row.id))
			.run();

		const inputs = parseJson<AiJobInputItem[]>(row.inputsJson, []);
		const options = parseJson<{ maxPages?: number; threshold?: number; labels?: string[] }>(row.optionsJson, {});
		let completed = row.completedItems;
		let failed = row.failedItems;
		let bytes = Buffer.byteLength(row.resultsJsonl ?? '');
		let stopped: string | null = null;

		for (let i = completed + failed; i < inputs.length; i++) {
			const item = inputs[i]!;
			const about = { index: i, custom_id: item.customId ?? null, source: item.object ?? item.url ?? 'inline' };
			let line: string;
			try {
				const result = await invoker({
					orgId: row.orgId,
					projectId: row.projectId,
					task: row.task as AiJobTask,
					model: row.model,
					input: item,
					options,
				});
				line = JSON.stringify({ ...about, ok: true, result });
				completed++;
			} catch (error) {
				line = JSON.stringify({ ...about, ok: false, error: error instanceof Error ? error.message : String(error) });
				failed++;
			}
			bytes += Buffer.byteLength(line) + 1;
			const stored = this.ctx.sqlite.run(
				`UPDATE ai_jobs SET completed_items = ?, failed_items = ?,
				   results_jsonl = CASE WHEN results_jsonl IS NULL THEN ? ELSE results_jsonl || char(10) || ? END
				 WHERE id = ? AND status = 'running'`,
				[completed, failed, line, line, row.id],
			);
			// Cancelled (or its org was removed) while the item ran.
			if (stored.changes === 0) return this.finishedJobView(row);
			if (bytes > MAX_JOB_RESULT_BYTES && i + 1 < inputs.length) {
				stopped = `Stopped after ${i + 1} of ${inputs.length} items: one job holds up to ${MAX_JOB_RESULT_BYTES / 1024 / 1024} MB of results. Put the rest in another job.`;
				break;
			}
		}

		let error = stopped ?? (completed === 0 && failed > 0 ? 'All items failed.' : null);
		if (row.outputPrefix) {
			try {
				await this.writeJobOutput(row.orgId, row.outputPrefix, row.id);
			} catch (cause) {
				error ??= `The results were not written to ${row.outputPrefix}: ${cause instanceof Error ? cause.message : String(cause)}`;
			}
		}
		this.ctx.db
			.update(aiJobs)
			.set({ status: error ? 'failed' : 'completed', error, finishedAt: this.ctx.now() })
			.where(and(eq(aiJobs.id, row.id), eq(aiJobs.status, 'running')))
			.run();
		return this.finishedJobView(row);
	}

	private finishedJobView(row: typeof aiJobs.$inferSelect): AiJobView {
		return this.toJobView(this.ctx.db.select().from(aiJobs).where(eq(aiJobs.id, row.id)).get() ?? row);
	}

	/** `<prefix>/<job id>.jsonl`; the results also stay on the job. */
	private async writeJobOutput(orgId: string, prefix: string, jobId: string): Promise<void> {
		const at = parseAiObjectUri(prefix);
		const storage = at && this.ctx.storage.byName(orgId, at.storage);
		if (!at || !storage) throw new NotFoundError(`Storage for "${prefix}"`);
		const row = this.ctx.db
			.select({ results: aiJobs.resultsJsonl })
			.from(aiJobs)
			.where(eq(aiJobs.id, jobId))
			.get();
		const folder = at.key.replace(/^\/+|\/+$/g, '');
		await this.ctx.storageObjects
			.platformAccess(storage.id)
			.write(at.bucket, `${folder ? `${folder}/` : ''}${jobId}.jsonl`, new TextEncoder().encode(`${row?.results ?? ''}\n`), 'application/x-ndjson');
	}

	// ---------------------------------------------------------------- Storage-Event Upload Rules (AI24)

	listUploadRules(principal: Principal): AiUploadRuleView[] {
		this.ctx.iam.require(principal, 'aiPolicy:read', { type: 'org' });
		const rows = this.ctx.db
			.select()
			.from(aiUploadRules)
			.where(eq(aiUploadRules.orgId, principal.orgId))
			.orderBy(desc(aiUploadRules.createdAt))
			.all();
		return rows.map((row) => this.toUploadRuleView(row));
	}

	listUploadRuns(principal: Principal, ruleId?: string, limit = 50): AiUploadRunView[] {
		this.ctx.iam.require(principal, 'ai:read', { type: 'org' });
		const where = ruleId
			? and(eq(aiUploadRuns.orgId, principal.orgId), eq(aiUploadRuns.ruleId, ruleId))
			: eq(aiUploadRuns.orgId, principal.orgId);
		const rows = this.ctx.db
			.select()
			.from(aiUploadRuns)
			.where(where)
			.orderBy(desc(aiUploadRuns.createdAt))
			.limit(Math.min(Math.max(limit, 1), 200))
			.all();
		return rows.map((row) => this.toUploadRunView(row));
	}

	createUploadRule(principal: Principal, raw: AiUploadRuleCreateInput): AiUploadRuleView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });

		const input = aiUploadRuleCreateSchema.parse(raw);
		const storage = this.ctx.storage.requireRow(principal, input.storage);
		// The rule tags, moves and writes objects on its own from here on.
		this.ctx.storage.requireStoragePermission(principal, 'storage:update', storage);

		const existing = this.ctx.db
			.select({ id: aiUploadRules.id })
			.from(aiUploadRules)
			.where(and(eq(aiUploadRules.orgId, principal.orgId), eq(aiUploadRules.name, input.name)))
			.get();
		if (existing) {
			throw new ConflictError(`AI upload rule "${input.name}" already exists in this organisation.`);
		}

		const id = `${AI_UPLOAD_RULE_ID_PREFIX}${newId('').slice(0, 16)}`;
		const now = this.ctx.now();
		this.ctx.db
			.insert(aiUploadRules)
			.values({
				id,
				orgId: principal.orgId,
				name: input.name,
				storageId: storage.id,
				storageName: storage.name,
				bucket: input.bucket,
				prefix: input.prefix ?? null,
				suffix: input.suffix ?? null,
				action: input.action,
				model: input.model,
				writeSidecar: input.writeSidecar,
				writeTags: input.writeTags,
				quarantinePrefix: input.quarantinePrefix ?? null,
				approvePrefix: input.approvePrefix ?? null,
				threshold: input.threshold,
				enabled: input.enabled,
				createdBy: principal.userId,
				createdAt: now,
				updatedAt: now,
			})
			.run();

		this.ctx.audit.record({
			principal,
			action: 'ai.uploadRule.create',
			resource: 'aiPolicy',
			resourceId: id,
			args: { name: input.name, storage: storage.name, bucket: input.bucket, action: input.action, model: input.model },
			result: 'ok',
		});
		this.ctx.projects.bump(principal.orgId);

		return this.toUploadRuleView(this.requireUploadRuleRow(principal.orgId, id));
	}

	updateUploadRule(principal: Principal, idOrName: string, raw: AiUploadRuleUpdateInput): AiUploadRuleView {
		this.assertFeatureEnabled();
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });

		const row = this.requireUploadRuleRow(principal.orgId, idOrName);
		const input = aiUploadRuleUpdateSchema.parse(raw);
		const now = this.ctx.now();

		this.ctx.db
			.update(aiUploadRules)
			.set({
				model: input.model ?? row.model,
				writeSidecar: input.writeSidecar ?? row.writeSidecar,
				writeTags: input.writeTags ?? row.writeTags,
				quarantinePrefix: input.quarantinePrefix !== undefined ? input.quarantinePrefix : row.quarantinePrefix,
				approvePrefix: input.approvePrefix !== undefined ? input.approvePrefix : row.approvePrefix,
				threshold: input.threshold ?? row.threshold,
				enabled: input.enabled ?? row.enabled,
				updatedAt: now,
			})
			.where(eq(aiUploadRules.id, row.id))
			.run();

		this.ctx.projects.bump(principal.orgId);
		return this.toUploadRuleView(this.requireUploadRuleRow(principal.orgId, row.id));
	}

	deleteUploadRule(principal: Principal, idOrName: string): void {
		this.ctx.iam.require(principal, 'aiPolicy:update', { type: 'org' });
		const row = this.requireUploadRuleRow(principal.orgId, idOrName);
		this.ctx.db.delete(aiUploadRules).where(eq(aiUploadRules.id, row.id)).run();
		this.ctx.projects.bump(principal.orgId);
	}

	/** Buckets watched by enabled AI upload rules; merged into `EventService.watchedBuckets`. */
	watchedBuckets(storageId: string): Set<string> {
		const rows = this.ctx.db
			.select({ bucket: aiUploadRules.bucket })
			.from(aiUploadRules)
			.where(and(eq(aiUploadRules.storageId, storageId), eq(aiUploadRules.enabled, true)))
			.all();
		return new Set(rows.map((r) => r.bucket));
	}

	/**
	 * Hook invoked by `EventService.ingestStorageWebhook` on `object-create` (AI24).
	 * Deduplicates strictly on `(rule_id, object_key, etag)` and skips `.yoal-ai.json` sidecars
	 * and destination quarantine/approve prefixes so rules never trigger infinite loops.
	 */
	onStorageObjectCreated(
		storageId: string,
		bucket: string,
		objectKey: string,
		etag: string,
	): string[] {
		if (objectKey.endsWith('.yoal-ai.json')) return [];
		const rules = this.ctx.db
			.select()
			.from(aiUploadRules)
			.where(and(eq(aiUploadRules.storageId, storageId), eq(aiUploadRules.bucket, bucket), eq(aiUploadRules.enabled, true)))
			.all();

		const createdIds: string[] = [];
		const now = this.ctx.now();
		const normEtag = etag || 'no-etag';

		for (const rule of rules) {
			if (rule.prefix && !objectKey.startsWith(rule.prefix)) continue;
			if (rule.suffix && !objectKey.endsWith(rule.suffix)) continue;
			// Prevent loops when objects are moved into quarantine or promoted to approvePrefix.
			if (rule.quarantinePrefix && objectKey.startsWith(rule.quarantinePrefix)) continue;
			if (rule.approvePrefix && objectKey.startsWith(rule.approvePrefix)) continue;

			const runId = `${AI_UPLOAD_RUN_ID_PREFIX}${newId('').slice(0, 16)}`;
			const res = this.ctx.sqlite.run(
				// The same file again under the same name is new work once the first one was moved away, or
				// when its check failed; otherwise it is the same event delivered twice.
				`INSERT INTO ai_upload_runs
				  (id, rule_id, org_id, bucket, object_key, etag, status, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, 'queued', ?)
				 ON CONFLICT (rule_id, object_key, etag) DO UPDATE
				   SET id = excluded.id, status = 'queued', error = NULL, finished_at = NULL, created_at = excluded.created_at
				   WHERE status = 'failed' OR (status = 'completed' AND moved_to_key IS NOT NULL)`,
				[runId, rule.id, rule.orgId, bucket, objectKey, normEtag, now],
			);
			if (res.changes > 0) createdIds.push(runId);
		}
		if (createdIds.length > 0) this.ctx.ai.work.wake();
		return createdIds;
	}

	/**
	 * Execute a queued storage-event AI run (AI24):
	 *  - Fetches object bytes via `storageOps`, calls AI invoker (`moderate`/`read`/`detect`),
	 *  - Optionally writes `<key>.yoal-ai.json` sidecar & object tags,
	 *  - Moves flagged objects to `quarantinePrefix` OR promotes approved objects from staging to `approvePrefix`.
	 */
	async executeUploadRun(
		runId: string,
		storageOps: AiUploadStorageOps,
		invoker: AiJobItemInvoker,
	): Promise<AiUploadRunView> {
		const run = this.ctx.db.select().from(aiUploadRuns).where(eq(aiUploadRuns.id, runId)).get();
		if (!run) throw new NotFoundError(`AI upload run "${runId}"`);

		// Kept on a failure too: a file that was moved before something else failed must be findable.
		let flagged: boolean | null = null;
		let movedToKey = run.movedToKey;
		try {
			const rule = this.ctx.db.select().from(aiUploadRules).where(eq(aiUploadRules.id, run.ruleId)).get();
			if (!rule) throw new Error('The rule was deleted before this upload was checked.');
			let obj: Awaited<ReturnType<AiUploadStorageOps['getObjectBytes']>>;
			try {
				obj = await storageOps.getObjectBytes(rule.storageId, run.bucket, run.objectKey);
			} catch (error) {
				// A late second delivery of an upload that was checked and moved: that result stands.
				if (error instanceof NotFoundError && run.movedToKey) {
					this.ctx.db
						.update(aiUploadRuns)
						.set({ status: 'completed', finishedAt: this.ctx.now() })
						.where(eq(aiUploadRuns.id, run.id))
						.run();
					return this.uploadRunView(run);
				}
				if (error instanceof NotFoundError) throw new Error('The object was gone before it was checked.');
				throw error;
			}
			const result = await invoker({
				orgId: run.orgId,
				task: rule.action as AiJobTask,
				model: rule.model,
				input: {
					data: Buffer.from(obj.bytes).toString('base64'),
					mime: obj.mime,
					customId: run.objectKey,
				},
				options: { threshold: rule.threshold },
			});

			flagged = this.extractFlagged(result);
			let sidecarKey: string | null = null;

			if (flagged && rule.quarantinePrefix) {
				const baseName = rule.prefix && run.objectKey.startsWith(rule.prefix)
					? run.objectKey.slice(rule.prefix.length)
					: run.objectKey;
				movedToKey = `${rule.quarantinePrefix.replace(/\/?$/, '/')}${baseName.replace(/^\/+/, '')}`;
				await storageOps.moveObject(rule.storageId, run.bucket, run.objectKey, movedToKey, obj.etag);
			} else if (!flagged && rule.approvePrefix) {
				const baseName = rule.prefix && run.objectKey.startsWith(rule.prefix)
					? run.objectKey.slice(rule.prefix.length)
					: run.objectKey;
				movedToKey = `${rule.approvePrefix.replace(/\/?$/, '/')}${baseName.replace(/^\/+/, '')}`;
				await storageOps.moveObject(rule.storageId, run.bucket, run.objectKey, movedToKey, obj.etag);
			}

			// After the move: a store that refuses tags must not leave a flagged file where it was.
			const targetKey = movedToKey ?? run.objectKey;
			if (rule.writeTags && storageOps.tagObject) {
				await storageOps.tagObject(rule.storageId, run.bucket, targetKey, {
					'yoal-ai-action': rule.action,
					'yoal-ai-status': flagged ? 'flagged' : 'approved',
				});
			}
			if (rule.writeSidecar) {
				sidecarKey = `${targetKey}.yoal-ai.json`;
				await storageOps.putObjectJson(rule.storageId, run.bucket, sidecarKey, {
					rule: rule.name,
					action: rule.action,
					model: rule.model,
					sourceKey: run.objectKey,
					etag: run.etag,
					flagged,
					movedToKey,
					result,
					processedAt: new Date(this.ctx.now()).toISOString(),
				});
			}

			this.ctx.db
				.update(aiUploadRuns)
				.set({
					status: 'completed',
					flagged,
					sidecarKey,
					movedToKey,
					resultJson: JSON.stringify(result),
					error: null,
					finishedAt: this.ctx.now(),
				})
				.where(eq(aiUploadRuns.id, run.id))
				.run();
		} catch (error) {
			this.ctx.db
				.update(aiUploadRuns)
				.set({
					status: 'failed',
					flagged,
					movedToKey,
					error: error instanceof Error ? error.message : String(error),
					finishedAt: this.ctx.now(),
				})
				.where(eq(aiUploadRuns.id, run.id))
				.run();
		}

		return this.uploadRunView(run);
	}

	private uploadRunView(run: typeof aiUploadRuns.$inferSelect): AiUploadRunView {
		return this.toUploadRunView(this.ctx.db.select().from(aiUploadRuns).where(eq(aiUploadRuns.id, run.id)).get() ?? run);
	}

	// ---------------------------------------------------------------- internals

	private extractFlagged(result: Record<string, unknown>): boolean {
		if (typeof result.flagged === 'boolean') return result.flagged;
		const results = result.results;
		if (Array.isArray(results)) {
			return results.some((r) => typeof r === 'object' && r !== null && (r as { flagged?: boolean }).flagged === true);
		}
		return false;
	}

	private requirePolicyRow(orgId: string, id: string): typeof aiPolicies.$inferSelect {
		const row = this.ctx.db
			.select()
			.from(aiPolicies)
			.where(and(eq(aiPolicies.orgId, orgId), eq(aiPolicies.id, id)))
			.get();
		if (!row) throw new NotFoundError(`AI policy "${id}"`);
		return row;
	}

	private requireJobRow(orgId: string, id: string): typeof aiJobs.$inferSelect {
		const row = this.ctx.db
			.select()
			.from(aiJobs)
			.where(and(eq(aiJobs.orgId, orgId), eq(aiJobs.id, id)))
			.get();
		if (!row) throw new NotFoundError(`AI job "${id}"`);
		return row;
	}

	private requireUploadRuleRow(orgId: string, idOrName: string): typeof aiUploadRules.$inferSelect {
		const row = this.ctx.db
			.select()
			.from(aiUploadRules)
			.where(and(eq(aiUploadRules.orgId, orgId), or(eq(aiUploadRules.id, idOrName), eq(aiUploadRules.name, idOrName))))
			.get();
		if (!row) throw new NotFoundError(`AI upload rule "${idOrName}"`);
		return row;
	}

	private toPolicyView(row: typeof aiPolicies.$inferSelect): AiPolicyView {
		return {
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			scope: row.scope as AiPolicyScope,
			targetId: row.targetId,
			moderation: parseJson<AiPolicyModeration>(row.moderationJson, DEFAULT_MODERATION),
			logging: row.logging as AiLoggingMode,
			maxRequestBytes: row.maxRequestBytes,
			maxImages: row.maxImages,
			maxPdfPages: row.maxPdfPages,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	}

	private toJobView(
		row: Omit<typeof aiJobs.$inferSelect, 'inputsJson'> & { resultsBytes?: number },
	): AiJobView {
		return {
			id: row.id,
			orgId: row.orgId,
			projectId: row.projectId,
			task: row.task as AiJobTask,
			model: row.model,
			status: row.status as AiJobStatus,
			totalItems: row.totalItems,
			completedItems: row.completedItems,
			failedItems: row.failedItems,
			outputPrefix: row.outputPrefix,
			resultsJsonl: row.resultsJsonl,
			resultsBytes: row.resultsBytes ?? Buffer.byteLength(row.resultsJsonl ?? ''),
			error: row.error,
			createdAt: row.createdAt,
			startedAt: row.startedAt,
			finishedAt: row.finishedAt,
		};
	}

	private toUploadRuleView(row: typeof aiUploadRules.$inferSelect): AiUploadRuleView {
		return {
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			storageId: row.storageId,
			storageName: row.storageName,
			bucket: row.bucket,
			prefix: row.prefix,
			suffix: row.suffix,
			action: row.action as AiUploadAction,
			model: row.model,
			writeSidecar: row.writeSidecar,
			writeTags: row.writeTags,
			quarantinePrefix: row.quarantinePrefix,
			approvePrefix: row.approvePrefix,
			threshold: row.threshold,
			enabled: row.enabled,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		};
	}

	private toUploadRunView(row: typeof aiUploadRuns.$inferSelect): AiUploadRunView {
		return {
			id: row.id,
			ruleId: row.ruleId,
			orgId: row.orgId,
			bucket: row.bucket,
			objectKey: row.objectKey,
			etag: row.etag,
			status: row.status as 'queued' | 'completed' | 'failed',
			flagged: row.flagged,
			sidecarKey: row.sidecarKey,
			movedToKey: row.movedToKey,
			result: row.resultJson ? parseJson<Record<string, unknown>>(row.resultJson, {}) : null,
			error: row.error,
			createdAt: row.createdAt,
			finishedAt: row.finishedAt,
		};
	}
}
