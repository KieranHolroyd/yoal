import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { AiGatewayDesired } from '@yoal/contracts';

export const DEFAULT_AI_GATEWAY_STATE_PATH = '/run/yoal/ai-gateway-state.json';

/** The helper verbs that start and stop the fixed `yoal-ai-gateway.service` unit. */
export interface AiGatewayHelper {
	aiGatewayStart(): Promise<void>;
	aiGatewayStop(): Promise<void>;
}

export interface AiGatewayConfigSyncOptions {
	statePath?: string;
	helper?: AiGatewayHelper;
	log?: (level: 'info' | 'warn', message: string) => void;
}

/**
 * Runs the separate `yoal-ai-gateway` ingress process (docs/AI.md §7.1): writes `desired.aiGateway`
 * to disk via atomic write + rename (skipped while `digest` is unchanged), and starts the unit
 * through the helper while desired state carries a gateway, stopping it once that goes away.
 */
export class AiGatewayConfigSync {
	private lastDigest: string | null = null;
	/** null until this agent run has started or stopped it; a stale unit from an earlier run is unknown. */
	private running: boolean | null = null;
	private readonly statePath: string;
	private readonly helper: AiGatewayHelper | null;
	private readonly log: (level: 'info' | 'warn', message: string) => void;

	constructor(options: AiGatewayConfigSyncOptions | string = {}) {
		const opts = typeof options === 'string' ? { statePath: options } : options;
		this.statePath = opts.statePath ?? DEFAULT_AI_GATEWAY_STATE_PATH;
		this.helper = opts.helper ?? null;
		this.log = opts.log ?? (() => undefined);
	}

	/** Write the state file and make the unit's run state match. Returns whether the file changed. */
	async apply(desired: AiGatewayDesired | null | undefined): Promise<boolean> {
		const changed = await this.sync(desired);
		await this.ensureRunning(Boolean(desired));
		return changed;
	}

	async sync(desired: AiGatewayDesired | null | undefined): Promise<boolean> {
		if (!desired) return false;
		if (desired.digest === this.lastDigest) return false;

		const tmp = `${this.statePath}.tmp.${process.pid}`;
		await fs.mkdir(dirname(this.statePath), { recursive: true, mode: 0o755 });
		await fs.writeFile(tmp, JSON.stringify(desired), { mode: 0o640 });
		await fs.rename(tmp, this.statePath);
		this.lastDigest = desired.digest;
		return true;
	}

	private async ensureRunning(wanted: boolean): Promise<void> {
		if (!this.helper || this.running === wanted) return;
		try {
			if (wanted) {
				await this.helper.aiGatewayStart();
				this.log('info', 'Started yoal-ai-gateway (this node serves the AI gateway)');
			} else {
				await this.helper.aiGatewayStop();
				if (this.running) this.log('info', 'This node no longer serves the AI gateway: stopped yoal-ai-gateway');
			}
			this.running = wanted;
		} catch (error) {
			// Left unset, so the next pull tries again (an older helper answers 501 until it updates).
			this.log('warn', `Could not ${wanted ? 'start' : 'stop'} yoal-ai-gateway: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
