import type { HelperLogEntry } from './helper-client.ts';

/**
 * Why a model server is not running, in a sentence its owner can act on (docs/AI.md §4.4).
 *
 * The helper only knows `failed` or `starting` plus a restart count. The unit's own journal says
 * the rest: systemd's result (out of memory, exit code), Podman's pull error, or the engine's last
 * error line. Pure, so every shape is covered by a test.
 */

const ANSI = /\u001b\[[0-9;]*m/g;
const MAX_REASON = 300;

const clip = (text: string): string => (text.length > MAX_REASON ? `${text.slice(0, MAX_REASON - 1)}…` : text);

/** Podman's lines about pulling: `Error: unable to copy from source docker://…: denied`. */
const PULL_ERROR = /(?:unable to copy from source|initializing source|reading manifest|manifest unknown|error pulling image|unauthorized|denied: )/i;
/** `ERROR …`, `panicked at …`, and Python's `ModuleNotFoundError: …`. */
const ENGINE_ERROR = /(?:error|fatal|panicked|exception)\b/i;
/** Lines that contain "error" but explain nothing: Podman's container events and systemd's own. */
const NOISE = /(?:container (?:create|init|start|died|remove|attach|cleanup)|image pull|Failed with result|Main process exited|Main PID|Traceback \(most recent call last\))/i;

export function aiFailureReason(entries: readonly Pick<HelperLogEntry, 'message'>[], memoryMb: number): string | null {
	const lines = entries.map((entry) => entry.message.replace(ANSI, '').trim()).filter(Boolean);
	const last = (test: (line: string) => boolean): string | undefined => [...lines].reverse().find(test);

	if (last((line) => /oom-kill|out of memory|OOM killer|status=137\b/i.test(line)))
		return `It ran out of memory (its limit is ${memoryMb} MB). Give the server more memory.`;

	const pull = last((line) => PULL_ERROR.test(line));
	if (pull) return clip(`The node could not download the engine image: ${pull.replace(/^Error:\s*/i, '')}`);

	const engine = last((line) => ENGINE_ERROR.test(line) && !NOISE.test(line));
	const code = /status=(\d+)/.exec(last((line) => /Main process exited/.test(line)) ?? '')?.[1];
	if (code === '139' || code === '132')
		return clip(
			`The engine crashed (exit ${code}). This usually means the engine version does not support this server's processor.${engine ? ` Last error: ${engine}` : ''}`,
		);
	if (engine) return clip(`The engine reported: ${engine}`);
	if (code) return `The engine stopped with exit code ${code}. Its logs say more.`;
	return null;
}
