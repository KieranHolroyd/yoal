import { readFileSync, statSync, writeFileSync } from 'node:fs';
import type { DesiredState, NodeEnvPayload } from '@yoal/contracts';

/**
 * The dashboard's settings for this node's agent.env (packages/contracts/src/node-settings.ts).
 * Desired state carries a digest; when it is new, fetch the values from the control plane and hand
 * them to the helper, which writes agent.env and restarts this agent (and the builder). A digest is
 * tried once: if the helper put the old file back, the next change on the dashboard is tried, not
 * this one again, so a setting the agent cannot start with never becomes a restart loop.
 */

export interface NodeEnvResult {
	digest: string;
	outcome: 'applied' | 'reverted' | 'rejected' | 'unchanged' | 'pending';
	message: string | null;
	at: string;
}

export interface HelperNodeEnvApi {
	applyAgentEnv(input: { digest: string; values: Record<string, string>; files: Record<string, string> }): Promise<NodeEnvResult>;
	agentEnvStatus(): Promise<NodeEnvResult | null>;
}

export class NodeEnvRunner {
	private cachedAttempt: {
		ino: number;
		size: number;
		mtimeMs: number;
		value: { digest: string; at: string } | null;
	} | null = null;

	constructor(
		private readonly options: {
			helper: HelperNodeEnvApi;
			controlUrl: string;
			nodeToken: () => string;
			/** Where the last digest tried is kept (survives the restart that applies it). */
			statePath: string;
			fetch?: typeof fetch;
			log?: (level: 'info' | 'warn', message: string) => void;
		},
	) {}

	async reconcile(state: DesiredState | null): Promise<void> {
		const digest = state?.nodeEnv?.digest;
		if (!digest) return;
		if (this.attempt()?.digest === digest) return;
		const response = await (this.options.fetch ?? fetch)(`${this.options.controlUrl}/api/agent/node-env`, {
			headers: { authorization: `Bearer ${this.options.nodeToken()}` },
			signal: AbortSignal.timeout(15_000),
		});
		if (!response.ok) throw new Error(`node-env: control plane answered ${response.status}`);
		const payload = (await response.json()) as NodeEnvPayload;
		// Desired state moved on while we fetched: the next round picks up the newer digest.
		if (payload.digest !== digest) return;
		const written = { digest, at: new Date().toISOString() };
		writeFileSync(this.options.statePath, `${JSON.stringify(written)}\n`, { mode: 0o600 });
		this.cachedAttempt = null;
		this.options.log?.('info', `Applying the dashboard's agent settings (${Object.keys(payload.values).length + Object.keys(payload.files).length} key(s)); the agent restarts`);
		await this.options.helper.applyAgentEnv({ digest, values: payload.values, files: payload.files });
	}

	/** For the heartbeat: the last digest tried and the helper's outcome for it. */
	async report(): Promise<NodeEnvResult | undefined> {
		const attempt = this.attempt();
		if (!attempt) return undefined;
		try {
			const status = await this.options.helper.agentEnvStatus();
			if (status?.digest === attempt.digest) return status;
		} catch {
			// an older helper, or it restarted: still pending as far as we know
		}
		return { digest: attempt.digest, outcome: 'pending', message: null, at: attempt.at };
	}

	private attempt(): { digest: string; at: string } | null {
		let info: ReturnType<typeof statSync>;
		try {
			info = statSync(this.options.statePath);
		} catch {
			this.cachedAttempt = null;
			return null;
		}
		if (
			this.cachedAttempt &&
			this.cachedAttempt.ino === info.ino &&
			this.cachedAttempt.size === info.size &&
			this.cachedAttempt.mtimeMs === info.mtimeMs
		) {
			return this.cachedAttempt.value;
		}
		try {
			const parsed = JSON.parse(readFileSync(this.options.statePath, 'utf8')) as { digest?: string; at?: string };
			const value = typeof parsed.digest === 'string' ? { digest: parsed.digest, at: parsed.at ?? new Date(0).toISOString() } : null;
			this.cachedAttempt = { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, value };
			return value;
		} catch {
			this.cachedAttempt = { ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, value: null };
			return null;
		}
	}
}
