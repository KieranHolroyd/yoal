import { nodeDrillLimits, type NodeOfflineDrillDesired } from '@yoal/contracts';
import { abortableSleep, WakeLatch, type SleepFn } from './wake-latch.ts';

/** Sleep cadence while a drill is active so expiry is noticed within a second. */
export const OFFLINE_DRILL_ACTIVE_SLEEP_MS = 1_000;

/**
 * The agent's half of a node offline drill (D235, `packages/contracts/src/node-drill.ts`).
 *
 * Pure state, so the rules are testable without a clock or a control plane:
 * - a drill is armed only from a freshly pulled desired state, never from the cached copy, so
 *   restarting the agent is a local way out;
 * - it ends at `endsAt`, or earlier when the cancel poll stops returning it, and is capped locally
 *   at the longest drill the control plane allows, so a skewed or stale `endsAt` cannot keep the
 *   node dark;
 * - an id that already ended is never armed again (the control plane's clock may still show it
 *   running for a moment after this node's clock ended it).
 */
export class OfflineDrill {
	#current: { id: string; until: number } | null = null;
	readonly #ended = new Set<string>();
	readonly #armed = new WakeLatch();

	/** Arm the drill desired state carries; returns true when this call started it. */
	arm(drill: NodeOfflineDrillDesired | null | undefined, now: number): boolean {
		if (!drill || this.#ended.has(drill.id) || this.#current?.id === drill.id) return false;
		const until = Math.min(drill.endsAt, now + nodeDrillLimits.maxSeconds * 1000);
		if (until <= now) return false;
		this.#current = { id: drill.id, until };
		this.#armed.notify();
		return true;
	}

	/**
	 * Park until `arm()` starts a drill or `signal` aborts. Returns at once when a drill is
	 * already active at `now`.
	 */
	waitForArm(signal: AbortSignal, now: number = Date.now()): Promise<void> {
		if (this.active(now)) return Promise.resolve();
		return this.#armed.wait(signal);
	}

	/**
	 * The cancel poll's answer. Returns true when it ended the drill: the control plane no longer
	 * lists it (cancelled or failed), or lists a different one.
	 */
	poll(drill: NodeOfflineDrillDesired | null, now: number): boolean {
		const current = this.#current;
		if (!current) return false;
		if (drill?.id === current.id) {
			// The end may only move earlier: a poll never extends the dark window.
			current.until = Math.min(current.until, drill.endsAt);
			return !this.active(now);
		}
		this.#end();
		return true;
	}

	/** Whether the node is dark right now; ends the drill once its time is up. */
	active(now: number): boolean {
		if (!this.#current) return false;
		if (now < this.#current.until) return true;
		this.#end();
		return false;
	}

	/** The running drill's id, for logs. */
	get id(): string | null {
		return this.#current?.id ?? null;
	}

	/** Milliseconds left, or 0 when not dark. */
	remainingMs(now: number): number {
		return this.#current ? Math.max(0, this.#current.until - now) : 0;
	}

	#end(): void {
		if (this.#current) this.#ended.add(this.#current.id);
		this.#current = null;
	}
}

export interface OfflineDrillLoopOptions {
	drill: OfflineDrill;
	/**
	 * Ask the control plane whether the active drill is still running. Return `null` or a drill
	 * object on a valid answer, or `undefined` when the answer could not be read/parsed.
	 */
	poll: (signal: AbortSignal) => Promise<NodeOfflineDrillDesired | null | undefined>;
	onStart?: () => void;
	onEnd?: () => void;
	now?: () => number;
	sleep?: SleepFn;
	pollMs?: number;
	activeSleepMs?: number;
}

/**
 * Event-driven offline drill loop (D235, D500): parks with zero wakeups while no drill is active,
 * wakes immediately when `OfflineDrill.arm()` arms a drill, and polls for cancellation every
 * `pollMs` (5 s) while sleeping at most `activeSleepMs` (1 s) until the drill ends.
 */
export async function runOfflineDrillLoop(
	options: OfflineDrillLoopOptions,
	signal: AbortSignal,
): Promise<void> {
	const nowFn = options.now ?? Date.now;
	const sleepFn = options.sleep ?? abortableSleep;
	const pollMs = Math.max(1, options.pollMs ?? nodeDrillLimits.pollMs);
	const activeSleepMs = Math.max(1, options.activeSleepMs ?? OFFLINE_DRILL_ACTIVE_SLEEP_MS);
	let wasActive = false;
	let lastPoll = 0;

	while (!signal.aborted) {
		const now = nowFn();
		let active = options.drill.active(now);
		if (!active) {
			if (wasActive) {
				wasActive = false;
				options.onEnd?.();
			}
			await options.drill.waitForArm(signal, now);
			continue;
		}
		if (!wasActive) {
			wasActive = true;
			options.onStart?.();
		}
		if (now - lastPoll >= pollMs) {
			lastPoll = now;
			try {
				const polled = await options.poll(signal);
				if (polled !== undefined && options.drill.poll(polled, nowFn())) active = false;
			} catch {
				// Unreachable is fine: the drill still ends on its own at `endsAt`.
			}
		}
		if (!active) {
			wasActive = false;
			options.onEnd?.();
			continue;
		}
		const remaining = options.drill.remainingMs(nowFn());
		await sleepFn(Math.min(activeSleepMs, Math.max(1, remaining)), signal);
	}
}
