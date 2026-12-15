import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { EDGE_CERTIFICATES_MAX, type EdgeResult, type EdgeStatus } from '@yoal/contracts';

/**
 * The node's edge as the agent sees it (D442), carried on every heartbeat as `edge`:
 *
 * - `validate`: Caddy's verdict on the config rendered from the current desired state. The admin
 *   API's `/load` validates and provisions a config inside the running Caddy (its own user and
 *   groups) before it swaps it in, so an answer from Caddy is the validation; an admin socket that
 *   did not answer is not a verdict and leaves the last one.
 * - `reload`: every load the agent made (a change, or a re-apply after Caddy restarted).
 * - `caddyGroups`: whether the running Caddy is in the agent's group, read from `/proc` every few
 *   minutes in the background. Caddy reads the sites and certificates the agent writes (0750
 *   `yoal:yoal`); one started before its `SupplementaryGroups` drop-in was loaded serves 404s that
 *   only showed over SSH (0.19.25).
 * - `certificates` and `certificateFetch`: set by the certificate probe and delivery.
 *
 * Nothing here runs on the heartbeat path except building the object.
 */

/** How often the Caddy process's groups are read. */
export const CADDY_GROUPS_INTERVAL_MS = 5 * 60_000;

export interface CaddyGroupsResult {
	ok: boolean | null;
	detail: string | null;
}

/** The first line of an error, clipped to what the heartbeat carries. */
export function errorLine(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	return text.split('\n')[0]!.trim().slice(0, 1_000) || 'unknown error';
}

/**
 * Whether a running `caddy` process is in group `gid`, from `/proc/<pid>/status` (`Gid:` and
 * `Groups:`). `ok: null` when it cannot tell: no `/proc` (macOS dev nodes), no visible Caddy
 * process (`hidepid`, another PID namespace) or no gid to compare.
 */
export async function caddyGroups(gid: number | null, procRoot = '/proc'): Promise<CaddyGroupsResult> {
	if (gid === null) return { ok: null, detail: 'The agent has no group id to compare.' };
	let entries: string[];
	try {
		entries = await fs.readdir(procRoot);
	} catch {
		return { ok: null, detail: 'No /proc on this host.' };
	}
	const pids = entries.filter((entry) => /^\d+$/.test(entry));
	for (const pid of pids) {
		const comm = await fs.readFile(join(procRoot, pid, 'comm'), 'utf8').catch(() => null);
		if (comm?.trim() !== 'caddy') continue;
		const status = await fs.readFile(join(procRoot, pid, 'status'), 'utf8').catch(() => null);
		if (!status) continue;
		const field = (name: string) =>
			(status.split('\n').find((line) => line.startsWith(`${name}:`)) ?? '')
				.slice(name.length + 1)
				.trim()
				.split(/\s+/)
				.filter(Boolean)
				.map(Number);
		const primary = field('Gid')[0];
		const groups = field('Groups');
		const ok = primary === gid || groups.includes(gid);
		return {
			ok,
			detail: ok ? `caddy pid ${pid} has gid ${gid}.` : `caddy pid ${pid} runs with gid ${primary ?? '?'} and groups ${groups.join(' ') || 'none'}; the agent's group is ${gid}.`,
		};
	}
	return { ok: null, detail: 'No caddy process is visible to the agent.' };
}

export interface EdgeStatusOptions {
	now?: () => number;
	/** The agent's group; Caddy must be in it. Null where `process.getgid` is missing. */
	gid?: number | null;
	/** Injected for tests. */
	readGroups?: (gid: number | null) => Promise<CaddyGroupsResult>;
	groupsIntervalMs?: number;
}

export class EdgeStatusTracker {
	#validate: (EdgeResult & { version?: number | null }) | null = null;
	#reload: (EdgeResult & { durationMs?: number | null }) | null = null;
	#groups: { ok: boolean | null; at: string; detail?: string | null } | null = null;
	#groupsAt = 0;
	#groupsInFlight: Promise<void> | null = null;
	#certificates: NonNullable<EdgeStatus['certificates']> = [];
	#fetch: EdgeResult | null = null;
	readonly #now: () => number;
	readonly #gid: number | null;
	readonly #readGroups: (gid: number | null) => Promise<CaddyGroupsResult>;
	readonly #groupsIntervalMs: number;

	constructor(options: EdgeStatusOptions = {}) {
		this.#now = options.now ?? Date.now;
		this.#gid = options.gid !== undefined ? options.gid : typeof process.getgid === 'function' ? process.getgid() : null;
		this.#readGroups = options.readGroups ?? ((gid) => caddyGroups(gid));
		this.#groupsIntervalMs = options.groupsIntervalMs ?? CADDY_GROUPS_INTERVAL_MS;
	}

	/**
	 * One `/load` into Caddy. `answered` is whether Caddy itself replied (accepted, or rejected the
	 * config with an HTTP error); only then is it a validation verdict for `version`.
	 */
	recordLoad(result: { ok: boolean; answered: boolean; error?: unknown; version: number | null; durationMs: number }): void {
		const at = new Date(this.#now()).toISOString();
		const error = result.ok ? null : errorLine(result.error);
		this.#reload = { ok: result.ok, at, error, durationMs: Math.max(0, Math.round(result.durationMs)) };
		if (result.ok || result.answered) this.#validate = { ok: result.ok, at, error, version: result.version };
	}

	/** The served certificates, from the TLS probe (capped to what a heartbeat carries). */
	setCertificates(certs: ReadonlyArray<{ host: string; notAfter: string; issuer?: string | null }>): void {
		this.#certificates = certs.slice(0, EDGE_CERTIFICATES_MAX).map((cert) => ({ host: cert.host, notAfter: cert.notAfter, issuer: cert.issuer ?? null }));
	}

	/** The last shared-certificate fetch; null clears it (distribution off). */
	setCertificateFetch(result: EdgeResult | null): void {
		this.#fetch = result;
	}

	/** Start a background groups read when one is due. Never waits; never throws. */
	refreshGroups(): void {
		if (this.#groupsInFlight || (this.#groupsAt !== 0 && this.#now() - this.#groupsAt < this.#groupsIntervalMs)) return;
		this.#groupsAt = this.#now();
		this.#groupsInFlight = this.#readGroups(this.#gid)
			.then((result) => {
				this.#groups = { ok: result.ok, at: new Date(this.#now()).toISOString(), detail: result.detail };
			})
			.catch((error: unknown) => {
				this.#groups = { ok: null, at: new Date(this.#now()).toISOString(), detail: errorLine(error) };
			})
			.finally(() => {
				this.#groupsInFlight = null;
			});
	}

	/** Wait for a groups read in flight (tests). */
	async settled(): Promise<void> {
		await this.#groupsInFlight;
	}

	/** The heartbeat's `edge` block, or null before anything is known (an idle worker at start). */
	report(): EdgeStatus | null {
		const edge: EdgeStatus = {
			...(this.#validate ? { validate: this.#validate } : {}),
			...(this.#reload ? { reload: this.#reload } : {}),
			...(this.#groups ? { caddyGroups: this.#groups } : {}),
			...(this.#certificates.length > 0 ? { certificates: this.#certificates } : {}),
			...(this.#fetch ? { certificateFetch: this.#fetch } : {}),
		};
		return Object.keys(edge).length > 0 ? edge : null;
	}
}
