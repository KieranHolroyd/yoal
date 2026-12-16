import { chmodSync, chownSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { ValidationError } from './validate.ts';

/**
 * `POST /v1/agent-env`: the dashboard's settings for this node's `/etc/yoal/agent.env`
 * (packages/contracts/src/node-settings.ts). The agent fetched them from the control plane; this
 * root side writes exactly the keys below (nothing else in the file changes), writes the two git
 * files, answers, then restarts the agent and the builder. If the agent is not active again within
 * 30 s, the previous file (and files) go back and it is restarted once more.
 *
 * Validated by hand like every helper verb (no `@yoal/contracts` at runtime): the rules mirror
 * node-settings.ts and are tested against it.
 */

const int = (min: number, max: number) => (value: string) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
const LISTEN = /^(?:\[[0-9a-f:.]+\]|[0-9a-z.-]*):\d{1,5}$/i;

export const AGENT_ENV_RULES: Record<string, (value: string) => boolean> = {
	YOAL_CADDY_LISTEN: (value) => {
		const entries = value.split(',').map((entry) => entry.trim());
		const port = (entry: string) => Number(entry.slice(entry.lastIndexOf(':') + 1));
		return entries.length >= 1 && entries.length <= 8 && entries.every((entry) => LISTEN.test(entry) && port(entry) >= 1 && port(entry) <= 65535);
	},
	YOAL_CERT_PROBE_ADDR: (value) => value === 'off' || /^(?:\[[0-9a-f:.]+\]|[0-9a-z.-]+):\d{1,5}$/i.test(value),
	YOAL_LOG_DRAIN: (value) => value === '0' || value === '1',
	YOAL_LOG_DRAIN_INTERVAL_MS: int(500, 60_000),
	YOAL_TELEMETRY_SPOOL_BYTES: int(1_048_576, 4 * 1024 ** 3),
	YOAL_TELEMETRY_SPOOL_BUCKETS: int(100, 1_000_000),
	YOAL_WORKLOAD_HEALTH_TIMEOUT_MS: int(1_000, 600_000),
	YOAL_ACCESS_CACHE_MS: int(0, 3_600_000),
	YOAL_BUILDER_TIMEOUT_SECONDS: int(30, 86_400),
	YOAL_BUILDER_MEMORY_MAX: (value) => /^\d{1,6}[KMGT]?$/.test(value),
	YOAL_BUILDER_CPU_QUOTA: (value) => /^\d{1,5}%$/.test(value),
	YOAL_BUILDER_POLL_MS: int(500, 600_000),
	YOAL_BUILDER_IDLE_POLL_MS: int(1_000, 3_600_000),
	YOAL_GIT_TOKEN: (value) => /^[\x21-\x7e]{8,512}$/.test(value),
	YOAL_GIT_TOKEN_HOSTS: (value) => value.split(',').every((host) => /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host.trim())),
	YOAL_PIPELINES: (value) => value === '0' || value === '1',
	YOAL_PIPELINE_MAX_JOBS: int(1, 64),
	YOAL_PIPELINE_POLL_MS: int(500, 600_000),
	YOAL_PIPELINE_LABELS: (value) => value.split(',').every((label) => /^[a-z0-9][a-z0-9._-]{0,62}$/i.test(label.trim())),
	YOAL_PIPELINE_ISOLATION: (value) => ['auto', 'container', 'sandbox'].includes(value),
	YOAL_PIPELINE_RUNNER_NAME: (value) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(value),
	YOAL_PIPELINE_CONTROL_URL: (value) => /^https?:\/\/[^\s"'\\]{1,2000}$/.test(value),
	// Agent-read feature flags (follow Platform → Environment → Switches).
	YOAL_FEATURE_PLATFORM_LOGS: (value) => value === '0' || value === '1',
	YOAL_FEATURE_EDGE_REQUEST_LOGS: (value) => value === '0' || value === '1',
	YOAL_FEATURE_OTLP_LOGS: (value) => value === '0' || value === '1',
	YOAL_FEATURE_PITR: (value) => value === '0' || value === '1',
};

/** Settings whose content is a file on the node; the env key names the path. */
export const AGENT_ENV_FILES: Record<string, { path: string; valid: (content: string) => boolean }> = {
	YOAL_GIT_SSH_KEY: {
		path: '/etc/yoal/git-ssh-key',
		valid: (content) => /^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]{20,16000}\n-----END [A-Z ]*PRIVATE KEY-----\n?$/.test(content),
	},
	YOAL_GIT_SSH_KNOWN_HOSTS: { path: '/etc/yoal/git-known-hosts', valid: (content) => content.length <= 65_536 && /^[\x20-\x7e\n]+$/.test(content) },
};

/** Key files are stored with a final newline; compare and write them in that form. */
function withTrailingNewline(content: string): string {
	return content.endsWith('\n') ? content : `${content}\n`;
}

export interface AgentEnvRequest {
	digest: string;
	values: Record<string, string>;
	files: Record<string, string>;
}

export function parseAgentEnvRequest(body: unknown): AgentEnvRequest {
	if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationError('body must be an object');
	const input = body as Record<string, unknown>;
	const extra = Object.keys(input).filter((key) => !['digest', 'values', 'files'].includes(key));
	if (extra.length) throw new ValidationError(`unexpected field ${extra[0]}`);
	if (typeof input.digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.digest)) throw new ValidationError('digest must be a sha256');
	const values: Record<string, string> = {};
	const files: Record<string, string> = {};
	const rawValues = input.values ?? {};
	const rawFiles = input.files ?? {};
	if (typeof rawValues !== 'object' || Array.isArray(rawValues) || rawValues === null) throw new ValidationError('values must be an object');
	if (typeof rawFiles !== 'object' || Array.isArray(rawFiles) || rawFiles === null) throw new ValidationError('files must be an object');
	for (const [key, value] of Object.entries(rawValues as Record<string, unknown>)) {
		const rule = AGENT_ENV_RULES[key];
		if (!rule) throw new ValidationError(`${key} is not an agent setting the dashboard may write`);
		if (typeof value !== 'string' || /[\r\n\0"\\$`]/.test(value) || !rule(value)) throw new ValidationError(`${key} has an invalid value`);
		values[key] = value;
	}
	for (const [key, value] of Object.entries(rawFiles as Record<string, unknown>)) {
		const file = AGENT_ENV_FILES[key];
		if (!file) throw new ValidationError(`${key} is not a file setting`);
		if (typeof value !== 'string' || value.includes('\0') || !file.valid(value)) throw new ValidationError(`${key} has invalid content`);
		files[key] = value;
	}
	return { digest: input.digest, values, files };
}

export interface AgentEnvResult {
	digest: string;
	outcome: 'applied' | 'reverted' | 'rejected' | 'unchanged' | 'pending';
	message: string | null;
	at: string;
}

export interface AgentEnvDeps {
	envFile?: string;
	/** systemctl argv runner; resolves to the exit code. */
	systemctl: (args: string[]) => Promise<number>;
	sleep?: (ms: number) => Promise<void>;
	log?: (message: string) => void;
	/** How long the agent gets to come back before the change is put back. */
	verifyAfterMs?: number;
}

export class AgentEnvManager {
	private result: AgentEnvResult | null = null;
	private busy = false;
	private readonly envFile: string;

	constructor(private readonly deps: AgentEnvDeps) {
		this.envFile = deps.envFile ?? '/etc/yoal/agent.env';
	}

	status(): AgentEnvResult | null {
		return this.result;
	}

	/** Write the managed keys; restart and verify happen after the response (the caller is the agent). */
	apply(request: AgentEnvRequest): AgentEnvResult {
		if (this.busy) return this.finish(request.digest, 'rejected', 'another change is being applied');
		const before = existsSync(this.envFile) ? readFileSync(this.envFile, 'utf8') : '';
		const lines = before.split('\n');
		const managed = new Set([...Object.keys(AGENT_ENV_RULES), ...Object.keys(AGENT_ENV_FILES)]);
		// Keep every line that is not a managed key; then append the managed keys that are set.
		const kept = lines.filter((line) => {
			const key = line.trim().split('=')[0]?.trim() ?? '';
			return !managed.has(key);
		});
		while (kept.length && kept[kept.length - 1] === '') kept.pop();
		const added: string[] = [];
		for (const [key, value] of Object.entries(request.values).sort(([a], [b]) => a.localeCompare(b))) added.push(`${key}=${value}`);
		for (const key of Object.keys(request.files).sort()) added.push(`${key}=${AGENT_ENV_FILES[key]!.path}`);
		const next = `${[...kept, ...(added.length ? ['# Managed from the dashboard (Settings → Server → Nodes); edits here are overwritten.', ...added] : [])]
			.filter((line, index, all) => !(line.startsWith('# Managed from the dashboard') && all.indexOf(line) !== index))
			.join('\n')}\n`;
		const filesChanged = Object.entries(AGENT_ENV_FILES).some(([key, file]) => {
			const requested = request.files[key];
			const want = requested === undefined ? undefined : withTrailingNewline(requested);
			const have = existsSync(file.path) ? readFileSync(file.path, 'utf8') : undefined;
			return want !== have && !(want === undefined && have === undefined);
		});
		if (next === before && !filesChanged) return this.finish(request.digest, 'unchanged', null);

		// Back up, then write: the env file keeps its owner and mode; key files are root-only.
		const backup = `${this.envFile}.previous`;
		// A `.previous` left by an earlier apply is not this apply's backup: drop it first.
		rmSync(backup, { force: true });
		const envExisted = existsSync(this.envFile);
		if (envExisted) copyFileSync(this.envFile, backup);
		const fileBackups: Array<{ path: string; existed: boolean }> = [];
		for (const [key, file] of Object.entries(AGENT_ENV_FILES)) {
			const existed = existsSync(file.path);
			if (existed) copyFileSync(file.path, `${file.path}.previous`);
			fileBackups.push({ path: file.path, existed });
			const content = request.files[key];
			if (content === undefined) rmSync(file.path, { force: true });
			else {
				writeFileSync(`${file.path}.tmp`, withTrailingNewline(content), { mode: 0o600 });
				renameSync(`${file.path}.tmp`, file.path);
			}
		}
		this.writeKeepingOwner(next);
		this.busy = true;
		const restore = () => {
			if (envExisted) renameSync(backup, this.envFile);
			else rmSync(this.envFile, { force: true });
			for (const file of fileBackups) {
				if (file.existed && existsSync(`${file.path}.previous`)) renameSync(`${file.path}.previous`, file.path);
				else if (!file.existed) rmSync(file.path, { force: true });
			}
		};
		void this.restartAndVerify(request.digest, restore, fileBackups.map((file) => file.path));
		return this.finish(request.digest, 'pending', 'written; the agent restarts with the new settings');
	}

	private writeKeepingOwner(text: string): void {
		let uid = 0;
		let gid = 0;
		let mode = 0o640;
		try {
			const stat = statSync(this.envFile);
			uid = stat.uid;
			gid = stat.gid;
			mode = stat.mode & 0o777;
		} catch {
			// a new file: root, 0640
		}
		writeFileSync(`${this.envFile}.tmp`, text, { mode });
		try {
			chownSync(`${this.envFile}.tmp`, uid, gid);
			chmodSync(`${this.envFile}.tmp`, mode);
		} catch {
			// tests run unprivileged
		}
		renameSync(`${this.envFile}.tmp`, this.envFile);
	}

	private async restartAndVerify(digest: string, restore: () => void, files: string[]): Promise<void> {
		const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
		const log = this.deps.log ?? (() => {});
		try {
			// Let the agent read the response before it is restarted.
			await sleep(1_000);
			await this.deps.systemctl(['try-restart', 'yoal-builder.service']);
			await this.deps.systemctl(['restart', 'yoal-agent.service']);
			await sleep(this.deps.verifyAfterMs ?? 30_000);
			const active = (await this.deps.systemctl(['is-active', '--quiet', 'yoal-agent.service'])) === 0;
			if (active) {
				rmSync(`${this.envFile}.previous`, { force: true });
				for (const path of files) rmSync(`${path}.previous`, { force: true });
				this.finish(digest, 'applied', null);
				log(`agent.env: applied ${digest.slice(0, 12)}`);
				return;
			}
			log(`agent.env: the agent did not come back with ${digest.slice(0, 12)}; reverting`);
			restore();
			await this.deps.systemctl(['restart', 'yoal-agent.service']);
			await this.deps.systemctl(['try-restart', 'yoal-builder.service']);
			this.finish(digest, 'reverted', 'the agent did not start with the new settings, so its previous settings were restored');
		} finally {
			this.busy = false;
		}
	}

	private finish(digest: string, outcome: AgentEnvResult['outcome'], message: string | null): AgentEnvResult {
		this.result = { digest, outcome, message, at: new Date().toISOString() };
		return this.result;
	}
}
