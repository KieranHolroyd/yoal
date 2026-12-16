import type { DatabaseBackupSummary } from '@yoal/contracts';

/**
 * "Verified N days ago" for a database's backups (D414): when a backup of it last restored
 * cleanly, by hand or by the scheduled check, and whether the newest check failed.
 */
export interface VerifiedLabel {
	text: string;
	tone: 'success' | 'warning' | 'danger' | 'muted';
	title: string;
}

const DAY_MS = 86_400_000;

export function daysAgo(iso: string, now = Date.now()): string {
	const days = Math.floor((now - Date.parse(iso)) / DAY_MS);
	if (!Number.isFinite(days) || days <= 0) return 'today';
	return days === 1 ? '1 day ago' : `${days} days ago`;
}

export function verifiedLabel(
	backup: Pick<DatabaseBackupSummary, 'enabled' | 'lastVerifiedAt' | 'verify'>,
	now = Date.now()
): VerifiedLabel | null {
	const verify = backup.verify;
	if (verify?.runningSince)
		return { text: 'Verifying…', tone: 'muted', title: 'A scheduled restore check is running.' };
	if (verify?.lastStatus === 'failed')
		return {
			text: 'Restore check failed',
			tone: 'danger',
			title: verify.lastError ?? 'The newest backup did not restore cleanly.'
		};
	if (backup.lastVerifiedAt) {
		const interval = verify?.intervalDays ?? 0;
		const age = now - Date.parse(backup.lastVerifiedAt);
		// Overdue: more than twice the interval (or 30 days without a schedule) since a clean restore.
		const stale = age > (interval > 0 ? interval * 2 : 30) * DAY_MS;
		return {
			text: `Verified ${daysAgo(backup.lastVerifiedAt, now)}`,
			tone: stale ? 'warning' : 'success',
			title: `A backup last restored cleanly on ${new Date(backup.lastVerifiedAt).toUTCString()}.`
		};
	}
	if (!backup.enabled) return null;
	return {
		text: 'Never verified',
		tone: 'warning',
		title:
			verify && verify.intervalDays > 0
				? 'The first scheduled restore check has not run yet.'
				: 'No backup has been restored to prove it works.'
	};
}
