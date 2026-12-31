import type { EmailCheck, EmailCheckState, EmailVerdict } from '@yoal/contracts';
import type { Tone } from '#lib/status.js';

/** Pure helpers for Email → Troubleshoot. */

const ORDER: Record<EmailCheckState, number> = { fail: 0, warn: 1, unknown: 2, info: 3, pass: 4 };

/** What needs somebody, worst first, apart from what is fine (in the order it was checked). */
export function splitChecks(checks: readonly EmailCheck[]): {
	attention: EmailCheck[];
	fine: EmailCheck[];
} {
	return {
		attention: checks
			.filter((check) => ORDER[check.state] < ORDER.info)
			.sort((a, b) => ORDER[a.state] - ORDER[b.state]),
		fine: checks.filter((check) => ORDER[check.state] >= ORDER.info)
	};
}

/** `4 checks passed, 1 note` */
export function passedLabel(fine: readonly EmailCheck[]): string {
	const passed = fine.filter((check) => check.state === 'pass').length;
	const notes = fine.length - passed;
	return [
		...(passed > 0 ? [`${passed} ${passed === 1 ? 'check' : 'checks'} passed`] : []),
		...(notes > 0 ? [`${notes} ${notes === 1 ? 'note' : 'notes'}`] : [])
	].join(', ');
}

export const VERDICTS: Record<EmailVerdict['state'], { tone: Tone; label: string }> = {
	ok: { tone: 'success', label: 'Working' },
	warn: { tone: 'warning', label: 'Needs a look' },
	fail: { tone: 'danger', label: 'Problem found' },
	off: { tone: 'neutral', label: 'Not in use' }
};
