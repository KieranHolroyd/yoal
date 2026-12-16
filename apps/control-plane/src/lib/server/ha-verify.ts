import type { HaVerifyView, Principal } from '@yoal/contracts';
import type { HaVerifyRevert, HaVerifySelfUpdateProbe } from '@yoal/core';
import { core } from './core.js';
import { queuePlatformConfig } from './platform-config-queue.js';
import { readUpdateStatus, selfUpdateAvailability } from './self-update.js';

/**
 * The control-plane half of HA post-apply verification (D451). Core evaluates the checks; this
 * layer owns what only this host can see (the self-updater's files) and what only it can write
 * (yoal.env, through the settings helper).
 */

/**
 * Can this host still update itself? The HA flags once broke exactly this on prod (the path unit
 * vanished with a restart), so it is one of the three checks. A dev server has no updater: skip.
 */
export function selfUpdateProbe(
	availability = selfUpdateAvailability(),
	status = readUpdateStatus()
): HaVerifySelfUpdateProbe {
	if (availability === 'unmanaged')
		return { status: 'skip', detail: 'This control plane is not an installed release; there is no updater to check.' };
	if (availability === 'not-enabled')
		return {
			status: 'fail',
			detail: 'The dashboard update trigger (yoal-update-self.path) is missing. Run `sudo yoal-update-self check` on the server.'
		};
	if (status?.running && status.stale)
		return { status: 'fail', detail: 'The last update stopped reporting progress; check `journalctl -u yoal-update-self`.' };
	return { status: 'pass', detail: 'The update trigger is installed and its status file reads.' };
}

/**
 * The inverse of a Turn on/off change: every key goes back to what the running process read from
 * yoal.env (set to its old value, or unset when it had none).
 */
export function inverseFlagChange(
	change: { set: Record<string, string>; unset: string[] },
	env: Record<string, string | undefined> = process.env
): { set: Record<string, string>; unset: string[] } {
	const set: Record<string, string> = {};
	const unset: string[] = [];
	for (const key of [...Object.keys(change.set), ...change.unset]) {
		const before = env[key];
		if (before === undefined) unset.push(key);
		else set[key] = before;
	}
	return { set, unset };
}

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
	return core.haVerify.latest(principal, selfUpdateProbe());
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
