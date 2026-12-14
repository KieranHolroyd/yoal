import { ApiError } from './errors.ts';
import type { HaInitPlanView } from './ha-checks.ts';

/**
 * `yoal ha init`'s one-pass flags step (D301). When the plan's only blockers are the
 * `YOAL_FEATURE_*` lines it still needs, `ha init --yes` asks the control plane to set them
 * (`POST /api/v1/ha/apply-flags`, the dashboard's Turn on step), waits for the restarted control
 * plane to report them, and goes on to apply the cluster settings in the same run.
 */

/** Refusals after which `ha init` prints the `yoal.env` lines by hand, as before D301. */
export const FLAG_FALLBACK_CODES = new Set(['not-owner', 'helper-unavailable', 'multiple-control-hosts']);

/**
 * The blockers that turning the plan's flags on does not clear: the flags blocker itself and any
 * check whose fix is one of those `yoal.env` lines are excluded (the dashboard's `clearedByFlags`
 * rule). Empty means the flags are all that stands between the plan and apply.
 */
export function blockersAfterFlags(view: Pick<HaInitPlanView, 'blockers' | 'flagsToChange'>): string[] {
	if (view.flagsToChange.length === 0) return view.blockers;
	return view.blockers.filter((blocker) => !view.flagsToChange.some((flag) => blocker.includes(flag.env)));
}

/** True when the flags step falls back to printing the lines: not the owner, no helper, several hosts, or an older control plane. */
export function isFlagFallback(error: unknown): error is ApiError {
	return error instanceof ApiError && (error.status === 404 || (error.code !== undefined && FLAG_FALLBACK_CODES.has(error.code)));
}

/** Why `ha init` did not set the flags itself, one line, ahead of the printed lines. */
export function flagFallbackReason(error: ApiError): string {
	if (error.status === 404) return 'this control plane is older than `ha init` setting flags itself';
	const detail = error.message.replace(/^\S+ \S+ failed \(\d+\): /, '');
	return detail || (error.code ?? 'refused');
}

export interface WaitForFeaturesOptions {
	/** `GET /readyz`: true once the control plane serves again. */
	readyz: () => Promise<boolean>;
	/** Re-plan `ha init`; throws while the control plane is restarting. */
	plan: () => Promise<{ view: HaInitPlanView; raw: unknown }>;
	timeoutMs?: number;
	intervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

export type WaitForFeaturesResult =
	| { ok: true; view: HaInitPlanView; raw: unknown }
	| { ok: false; lastView: HaInitPlanView | null; lastError: string | null };

/**
 * Wait until `/readyz` answers and the running build reports the new features: a re-plan with no
 * `flagsToChange`. The old process keeps answering with the old flags until the helper restarts
 * it, so an unchanged plan is simply "not yet". A start that fails is reverted by the helper, and
 * then the plan never changes: that is the timeout.
 */
export async function waitForFeatures(options: WaitForFeaturesOptions): Promise<WaitForFeaturesResult> {
	const timeoutMs = options.timeoutMs ?? 240_000;
	const intervalMs = options.intervalMs ?? 2_000;
	const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const now = options.now ?? Date.now;
	const deadline = now() + timeoutMs;
	let lastView: HaInitPlanView | null = null;
	let lastError: string | null = null;
	while (true) {
		try {
			if (await options.readyz()) {
				const planned = await options.plan();
				lastView = planned.view;
				lastError = null;
				if (planned.view.flagsToChange.length === 0) return { ok: true, view: planned.view, raw: planned.raw };
			}
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		if (now() >= deadline) return { ok: false, lastView, lastError };
		await sleep(intervalMs);
	}
}
