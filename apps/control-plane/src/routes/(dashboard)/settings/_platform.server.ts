import { error, fail } from '@sveltejs/kit';
import {
	validatePlatformConfigValue,
	type PlatformConfigKey,
	type PlatformConfigSection,
	type Principal
} from '@yoal/contracts';
import {
	OWNER_ONLY_MESSAGE,
	configAvailability,
	configInFlight,
	configPending,
	localRestartPending,
	readConfigStatus
} from '#lib/server/platform-config.js';
import {
	canConfigure,
	queuePlatformConfig,
	type PlatformConfigBody
} from '#lib/server/platform-config-queue.js';

/** Shared by Platform → Platform backups and Platform → Notification channels. */

export function requireOwnerPage(locals: App.Locals): Principal {
	if (!canConfigure(locals.principal)) error(403, OWNER_ONLY_MESSAGE);
	return locals.principal;
}

export function configState() {
	const status = readConfigStatus();
	return {
		availability: configAvailability(),
		status,
		pending: configPending(),
		inFlight: configInFlight(status),
		/** Dev server: saved settings apply after a restart. */
		restartPending: localRestartPending()
	};
}

/**
 * Gate, then queue a request for the root helper and audit it (keys only, never values).
 * Returns a form-action result. The gate and queue live in `platform-config-queue.ts`, which
 * `POST /api/v1/ha/apply-flags` shares (D301).
 */
export function queueConfig(locals: App.Locals, body: PlatformConfigBody, success: string) {
	const outcome = queuePlatformConfig(locals.principal, body, success);
	if (!outcome.ok) return fail(outcome.status, { message: outcome.message });
	return outcome.requestId === undefined
		? { success: outcome.success }
		: { success: outcome.success, requestId: outcome.requestId };
}

/**
 * Turn submitted fields into `set`/`unset` for a section. Blank secret fields keep the current
 * value; blank optional fields are removed. Returns field errors keyed by form field name.
 */
export function collect(
	fields: Array<{
		field: string;
		key: PlatformConfigKey;
		value: string;
		secret?: boolean;
		required?: boolean;
		label: string;
	}>
): { set: Record<string, string>; unset: string[]; fieldErrors: Record<string, string> } {
	const set: Record<string, string> = {};
	const unset: string[] = [];
	const fieldErrors: Record<string, string> = {};
	for (const { field, key, value, secret, required, label } of fields) {
		if (!value) {
			if (secret) {
				if (required && !process.env[key]) fieldErrors[field] = `${label} is required.`;
				continue;
			}
			if (required) fieldErrors[field] = `${label} is required.`;
			else unset.push(key);
			continue;
		}
		const problem = validatePlatformConfigValue(key, value);
		if (problem) fieldErrors[field] = `${label} ${problem}.`;
		else set[key] = value;
	}
	return { set, unset, fieldErrors };
}

export function fieldFailure(fieldErrors: Record<string, string>) {
	return fail(400, { message: Object.values(fieldErrors)[0] ?? 'Check the form.', fieldErrors });
}

export type Section = PlatformConfigSection;
