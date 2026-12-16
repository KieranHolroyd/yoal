import type { ForbiddenDetails } from '@yoal/contracts';

/**
 * The extra fields an actionable 403 carries (D480), for any refusal that has them: core's and
 * contracts' `ForbiddenError` and `StepUpRequiredError` all expose `details`. Recognised by shape
 * rather than `instanceof`, because the two packages each have their own error classes.
 *
 * Only extra fields: `error`, `message` and `permission` stay exactly as each surface already
 * sends them, so clients that read those keep working.
 */
export function forbiddenExtras(error: unknown): Omit<ForbiddenDetails, 'permission'> | Record<string, never> {
	if (typeof error !== 'object' || error === null) return {};
	const details = (error as { details?: unknown }).details;
	if (!details || typeof details !== 'object') return {};
	const value = details as Partial<ForbiddenDetails>;
	if (typeof value.label !== 'string' || typeof value.hint !== 'string') return {};
	const { permission: _permission, ...extras } = value as ForbiddenDetails;
	return extras;
}
