import type { HaVerifySelfUpdateProbe } from '@yoal/core';
import type { SelfUpdateAvailability } from './self-update.js';
import type { UpdateStatusView } from './self-update.js';

/** The pure halves of HA post-apply verification (D451); `ha-verify.ts` wires them to core. */

/**
 * Can this host still update itself? The HA flags once broke exactly this on prod (the path unit
 * vanished with a restart), so it is one of the three checks. A dev server has no updater: skip.
 */
export function selfUpdateProbe(
	availability: SelfUpdateAvailability,
	status: UpdateStatusView | null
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

