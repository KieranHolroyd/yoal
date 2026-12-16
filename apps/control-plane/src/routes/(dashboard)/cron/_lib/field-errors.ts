/**
 * Per-field errors for the schedule form (D374). The cron REST API answers a bad request with
 * zod `issues` (`{ path, message }`); each issue whose path names a field the form shows lands
 * under that field, as the projects dialog does with `fieldErrors`. Whatever is left (a business
 * rule with no path, an issue on a field the form does not show) stays in the form's alert.
 */

/** The fields the form can mark, by issue path. Nested target paths keep their first two parts. */
export const CRON_FORM_FIELDS = [
	'name',
	'description',
	'schedule',
	'timezone',
	'timeoutSeconds',
	'maxRetries',
	'pauseAfterFailures',
	'target.url',
	'target.method',
	'target.body',
	'target.path',
	'target.headers',
	'target.successStatuses',
	'target.database',
	'target.function',
	'target.mode',
	'target.role',
	'target.broker',
	'target.queue',
	'target.delaySeconds',
	'target.project',
	'target.cron',
	'target.job'
] as const;
export type CronFormField = (typeof CRON_FORM_FIELDS)[number];

export interface CronIssue {
	path?: unknown;
	message?: unknown;
}

export interface CronFormErrors {
	fields: Partial<Record<CronFormField, string>>;
	/** For the alert: an unplaced message, or a pointer to the fields; null when there is neither. */
	message: string | null;
}

const KNOWN = new Set<string>(CRON_FORM_FIELDS);

/** The form field an issue path points at, or null. */
export function cronFieldFor(path: unknown): CronFormField | null {
	if (!Array.isArray(path) || path.length === 0) return null;
	const parts = path.map(String);
	const key = parts[0] === 'target' ? parts.slice(0, 2).join('.') : parts[0]!;
	return KNOWN.has(key) ? (key as CronFormField) : null;
}

/** Sort a failed save into field errors and one alert message. */
export function cronFormErrors(message: string, issues: readonly CronIssue[] = []): CronFormErrors {
	const fields: CronFormErrors['fields'] = {};
	const unplaced: string[] = [];
	for (const issue of issues) {
		const text =
			typeof issue.message === 'string' && issue.message ? issue.message : 'Check this value.';
		const field = cronFieldFor(issue.path);
		if (field && !fields[field]) fields[field] = text;
		else if (!field) {
			const where =
				Array.isArray(issue.path) && issue.path.length ? `${issue.path.join('.')}: ` : '';
			unplaced.push(`${where}${text}`);
		}
	}
	if (unplaced.length > 0) return { fields, message: unplaced.join(' ') };
	if (Object.keys(fields).length > 0) return { fields, message: 'Check the highlighted fields.' };
	return { fields, message: message || null };
}
