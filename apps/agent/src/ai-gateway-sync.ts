import { promises as fs } from 'node:fs';
import { dirname } from 'node:path';
import type { AiGatewayDesired } from '@yoal/contracts';

export const DEFAULT_AI_GATEWAY_STATE_PATH = '/run/yoal/ai-gateway-state.json';

/**
 * Syncs `desired.aiGateway` onto disk for the separate `yoal-ai-gateway` ingress process
 * via atomic write + rename (docs/AI.md §7.1). Skips disk writes when `digest` is unchanged.
 */
export class AiGatewayConfigSync {
	private lastDigest: string | null = null;
	private readonly statePath: string;

	constructor(statePath = DEFAULT_AI_GATEWAY_STATE_PATH) {
		this.statePath = statePath;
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
}
