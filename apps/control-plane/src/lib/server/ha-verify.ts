import type { HaVerifyView, Principal } from '@yoal/contracts';
import type { HaVerifyRevert } from '@yoal/core';
import { core } from './core.js';
import { inverseFlagChange, selfUpdateProbe } from './ha-verify-checks.js';
import { queuePlatformConfig } from './platform-config-queue.js';
import { readUpdateStatus, selfUpdateAvailability } from './self-update.js';

/**
 * The control-plane half of HA post-apply verification (D451). Core evaluates the checks; this
 * layer owns what only this host can see (the self-updater's files) and what only it can write
 * (yoal.env, through the settings helper).
 */

/** Start a verification for a queued Turn on/off; never fails the change itself. */
export function startFlagsVerification(
	principal: Principal,
	change: { set: Record<string, string>; unset: string[]; on: boolean; flags: Array<{ name: string }> }
): string | undefined {
	try {
		const inverse = inverseFlagChange(change);
		const names = change.flags.map((flag) => flag.name).join(', ');
		const revert: HaVerifyRevert = {
			kind: 'flags',
			...inverse,
			summary: `Turn ${change.on ? 'off' : 'back on'} ${names} (yoal.env as it was; the control plane restarts).`
		};
		return core.haVerify.start(principal, revert).id;
	} catch {
		return undefined;
	}
}

export function latestVerification(principal: Principal): HaVerifyView | null {
	return core.haVerify.latest(principal, selfUpdateProbe(selfUpdateAvailability(), readUpdateStatus()));
}

export type RevertOutcome = { ok: true; message: string } | { ok: false; status: number; message: string };

/** Revert a failed run: a profile revert is applied by core, a flags revert is queued here. */
export function revertVerification(principal: Principal, id: string): RevertOutcome {
	const revert = core.haVerify.revert(principal, id);
	if (revert.kind === 'profile') return { ok: true, message: `Reverted: ${revert.summary}` };
	const outcome = queuePlatformConfig(
		principal,
		{ action: 'configure', section: 'system', set: revert.set, unset: revert.unset },
		`Reverting: ${revert.summary}`
	);
	if (!outcome.ok) return outcome;
	core.haVerify.markReverted(principal, id);
	return { ok: true, message: outcome.success };
}
