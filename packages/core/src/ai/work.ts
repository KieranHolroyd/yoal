import {
	AI_WORKLOAD_JWT_AUDIENCE,
	aiKeyLimitsSchema,
	parseAiObjectUri,
	type AiJobInputItem,
	type AiJobTask,
} from '@yoal/contracts';
import { featureEnabled } from '../config.ts';
import type { CoreContext } from '../context.ts';
import { egressFetch, type EgressSeams } from '../egress.ts';
import type { AiJobItemInvoker, AiUploadStorageOps } from './products.ts';

/** Batch jobs running at once, on the whole install and per org. */
const JOB_SLOTS = 2;
const JOB_SLOTS_PER_ORG = 1;
/** Upload checks running at once. Their own slots, so a long job never holds up an upload. */
const UPLOAD_SLOTS = 4;
const UPLOAD_SLOTS_PER_ORG = 2;
/** Without a wake-up the queues are read once a minute, for work a restart left behind. */
const SWEEP_MS = 60_000;
/** One request may wait for a cold start and then a slow CPU. */
const REQUEST_TIMEOUT_MS = 10 * 60_000;
const TOKEN_TTL_SECONDS = 15 * 60;
/** Waits before trying again while the model is busy, starting or briefly unreachable. */
const RETRY_WAITS_MS = [5_000, 15_000, 30_000];
const RETRY_STATUSES = new Set([429, 502, 503, 504, 524]);
/** Finished jobs with their results, and upload checks, are kept this long. */
const KEEP_FINISHED_MS = 30 * 86_400_000;

const TASK_PATHS: Record<AiJobTask, string> = {
	moderate: '/moderations',
	read: '/read',
	detect: '/images/detect',
	transcribe: '/audio/transcriptions',
};

export interface AiWorkSeams extends EgressSeams {
	/** The request to the gateway. */
	gatewayFetch?: typeof fetch;
	retryWaitsMs?: readonly number[];
}

/**
 * Runs the queued batch jobs (AI23) and upload checks (AI24) of docs/AI.md §9.4.
 *
 * The control plane's loop calls `tick()` on the primary only. Work goes through the public gateway
 * with a short-lived workload token for the org, so model access, limits and usage are the
 * gateway's, as for any other caller. A job writes each result down as it comes and carries on
 * from there after a restart.
 */
export class AiWorkRunner {
	/** Work this process has in hand, by job or run id, with the org it counts against. */
	private readonly jobs = new Map<string, string>();
	private readonly uploads = new Map<string, string>();
	private readonly running = new Set<Promise<unknown>>();
	private woken = true;
	private lastSweepAt = Number.NEGATIVE_INFINITY;
	seams: AiWorkSeams = {};

	constructor(private readonly ctx: CoreContext) {}

	/** Something was queued: look at the queues on the next tick. */
	wake(): void {
		this.woken = true;
	}

	/** Start whatever fits in the free slots. Never waits for the work itself. */
	tick(): void {
		if (!featureEnabled(this.ctx.config, 'AI')) return;
		const now = this.ctx.now();
		if (!this.woken && now - this.lastSweepAt < SWEEP_MS) return;
		this.woken = false;
		this.lastSweepAt = now;
		// `running` without a slot here is a job the previous process had in hand.
		this.start('ai_jobs', "status IN ('queued', 'running')", this.jobs, JOB_SLOTS, JOB_SLOTS_PER_ORG, (id) =>
			this.ctx.ai.products.executeJob(id, this.invoker),
		);
		this.start('ai_upload_runs', "status = 'queued'", this.uploads, UPLOAD_SLOTS, UPLOAD_SLOTS_PER_ORG, (id) =>
			this.ctx.ai.products.executeUploadRun(id, this.storageOps, this.invoker),
		);
	}

	/** Resolves once nothing is in hand (tests). */
	async settled(): Promise<void> {
		while (this.running.size > 0) await Promise.allSettled(this.running);
	}

	/** Drop finished work past its keep time. */
	prune(): void {
		const before = this.ctx.now() - KEEP_FINISHED_MS;
		this.ctx.sqlite.run('DELETE FROM ai_jobs WHERE finished_at < ?', [before]);
		this.ctx.sqlite.run('DELETE FROM ai_upload_runs WHERE finished_at < ?', [before]);
	}

	private start(
		table: 'ai_jobs' | 'ai_upload_runs',
		where: string,
		held: Map<string, string>,
		slots: number,
		slotsPerOrg: number,
		run: (id: string) => Promise<unknown>,
	): void {
		if (held.size >= slots) return;
		// The oldest few of every org, so one org's long queue cannot hide another's single item.
		const rows = this.ctx.sqlite
			.query<{ id: string; org_id: string }, [number]>(
				`SELECT id, org_id FROM (
				   SELECT id, org_id, created_at,
				          ROW_NUMBER() OVER (PARTITION BY org_id ORDER BY created_at, id) AS place
				   FROM ${table} WHERE ${where})
				 WHERE place <= ? ORDER BY created_at, id`,
			)
			.all(slotsPerOrg + slots);
		for (const row of rows) {
			if (held.size >= slots) return;
			if (held.has(row.id)) continue;
			if ([...held.values()].filter((orgId) => orgId === row.org_id).length >= slotsPerOrg) continue;
			held.set(row.id, row.org_id);
			const work = run(row.id)
				.catch((error: unknown) => console.error(`[ai-work] ${row.id}:`, error))
				.finally(() => {
					held.delete(row.id);
					this.running.delete(work);
					this.woken = true;
				});
			this.running.add(work);
		}
	}

	// ---------------------------------------------------------------- objects

	private readonly storageOps: AiUploadStorageOps = {
		getObjectBytes: async (storageId, bucket, key) => this.objects(storageId).read(bucket, key, this.maxBytes),
		putObjectJson: async (storageId, bucket, key, payload) => {
			await this.objects(storageId).write(
				bucket,
				key,
				new TextEncoder().encode(JSON.stringify(payload, null, 2)),
				'application/json',
			);
		},
		tagObject: (storageId, bucket, key, tags) => this.objects(storageId).tag(bucket, key, tags),
		moveObject: (storageId, bucket, from, to, etag) => this.objects(storageId).move(bucket, from, to, etag),
	};

	private objects(storageId: string) {
		return this.ctx.storageObjects.platformAccess(storageId);
	}

	/** Larger files are refused before they are read: the gateway would answer 413. */
	private get maxBytes(): number {
		return aiKeyLimitsSchema.parse({}).maxRequestBytes;
	}

	// ---------------------------------------------------------------- one item

	readonly invoker: AiJobItemInvoker = async (item) => {
		const media = await this.media(item.orgId, item.task, item.input);
		const waits = this.seams.retryWaitsMs ?? RETRY_WAITS_MS;
		for (let attempt = 0; ; attempt++) {
			const outcome = await this.request(item, media);
			if (outcome.ok) return outcome.body;
			const wait = waits[attempt];
			if (!outcome.retry || wait === undefined) throw new Error(outcome.message);
			await new Promise((resolve) => setTimeout(resolve, wait));
		}
	};

	/** The bytes to send; null when the gateway fetches the URL itself (with its own egress check). */
	private async media(
		orgId: string,
		task: AiJobTask,
		input: AiJobInputItem,
	): Promise<{ bytes: Uint8Array; mime: string; name: string } | null> {
		if (input.object) {
			const at = parseAiObjectUri(input.object);
			if (!at?.key) throw new Error(`"${input.object}" is not yoal://<storage>/<bucket>/<key>.`);
			const storage = this.ctx.storage.byName(orgId, at.storage);
			if (!storage) throw new Error(`Storage "${at.storage}" was not found.`);
			const found = await this.objects(storage.id).read(at.bucket, at.key, this.maxBytes);
			return { bytes: found.bytes, mime: mediaType(found.bytes, input.mime ?? found.mime), name: fileName(at.key) };
		}
		if (input.data) {
			const bytes = new Uint8Array(Buffer.from(input.data, 'base64'));
			return { bytes, mime: mediaType(bytes, input.mime), name: fileName(input.customId ?? 'input') };
		}
		if (task !== 'transcribe') return null;
		const url = input.url!;
		const response = await egressFetch(url, { signal: AbortSignal.timeout(120_000) }, this.seams);
		if (!response.ok) throw new Error(`Fetching ${url} failed with HTTP ${response.status}.`);
		const bytes = await readCapped(response, this.maxBytes);
		return {
			bytes,
			mime: mediaType(bytes, input.mime ?? response.headers.get('content-type')),
			name: fileName(new URL(url).pathname),
		};
	}

	private async request(
		item: Parameters<AiJobItemInvoker>[0],
		media: { bytes: Uint8Array; mime: string; name: string } | null,
	): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; retry: boolean; message: string }> {
		const token = await this.ctx.signingKeys.sign(
			'workload',
			{
				sub: 'yoal:ai-work',
				aud: AI_WORKLOAD_JWT_AUDIENCE,
				org_id: item.orgId,
				...(item.projectId ? { project_id: item.projectId } : {}),
			},
			TOKEN_TTL_SECONDS,
		);
		const { threshold, maxPages, labels } = item.options;
		const headers: Record<string, string> = { authorization: `Bearer ${token}` };
		let body: FormData | string;
		if (media) {
			const form = new FormData();
			form.set('model', item.model);
			form.set('file', new Blob([media.bytes.slice().buffer as ArrayBuffer], { type: media.mime }), media.name);
			if (threshold !== undefined) form.set('threshold', String(threshold));
			if (maxPages !== undefined) form.set('max_pages', String(maxPages));
			if (labels?.length) form.set('labels', labels.join(','));
			if (item.task === 'transcribe') form.set('response_format', 'verbose_json');
			body = form;
		} else {
			headers['content-type'] = 'application/json';
			const input = { url: item.input.url };
			body = JSON.stringify({
				model: item.model,
				input: item.task === 'moderate' ? [input] : input,
				threshold,
				max_pages: maxPages,
				labels,
			});
		}

		let response: Response;
		let text: string;
		try {
			response = await (this.seams.gatewayFetch ?? fetch)(
				`https://ai.${this.ctx.config.contentDomain}/v1${TASK_PATHS[item.task]}`,
				{ method: 'POST', headers, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
			);
			text = await response.text();
		} catch (error) {
			return {
				ok: false,
				retry: true,
				message: `The AI gateway did not answer: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
		let parsed: Record<string, unknown> | null = null;
		try {
			parsed = JSON.parse(text) as Record<string, unknown>;
		} catch {}
		// A slow answer starts with a 200 before the outcome is known, so the body decides (D532).
		const failure = parsed?.error as { message?: string } | undefined;
		if (response.ok && parsed && !failure) return { ok: true, body: parsed };
		return {
			ok: false,
			retry: RETRY_STATUSES.has(response.status),
			message: failure?.message ?? `The AI gateway answered HTTP ${response.status}.`,
		};
	}
}

function fileName(path: string): string {
	return path.split('/').pop()?.replace(/[^\w.-]+/g, '_').slice(-120) || 'input';
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
	const tooLarge = () => new Error(`The file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
	if (Number(response.headers.get('content-length') ?? 0) > maxBytes) {
		await response.body?.cancel().catch(() => {});
		throw tooLarge();
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	for await (const chunk of response.body ?? []) {
		total += chunk.byteLength;
		if (total > maxBytes) throw tooLarge();
		chunks.push(chunk);
	}
	return new Uint8Array(Buffer.concat(chunks));
}

/** What the file is. Uploads often carry no useful type, so its first bytes are asked before that. */
export function mediaType(bytes: Uint8Array, declared?: string | null): string {
	const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
	if (head.startsWith('%PDF-')) return 'application/pdf';
	if (head.startsWith('\x89PNG')) return 'image/png';
	if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
	if (head.startsWith('GIF8')) return 'image/gif';
	if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
	if (head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') return 'audio/wav';
	return declared?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
}
