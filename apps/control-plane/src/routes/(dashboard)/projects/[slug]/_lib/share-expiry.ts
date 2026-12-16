/** Longest day-count share preset accepted from the form (10 years). */
export const MAX_SHARE_PRESET_DAYS = 3650;

const DAY_MS = 86_400_000;

/**
 * Expiry instant for a day-count preset ("1", "7", "30"), or null when the value is not a
 * whole number of days between 1 and MAX_SHARE_PRESET_DAYS. Bounding the count keeps the
 * result inside Date's range, so toISOString() cannot throw.
 */
export function sharePresetExpiry(preset: string, now: number): string | null {
	if (!/^\d+$/.test(preset)) return null;
	const days = Number(preset);
	if (!Number.isSafeInteger(days) || days < 1 || days > MAX_SHARE_PRESET_DAYS) return null;
	return new Date(now + days * DAY_MS).toISOString();
}
