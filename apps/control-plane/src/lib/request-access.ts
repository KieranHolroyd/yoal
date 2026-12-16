import type { RequestAccessSuggestion } from '@yoal/contracts';
import { toast } from '#lib/inbox/toast.js';

/**
 * "Request access" on a refusal (D480). Files a just-in-time access request (IAM.md I22, §9.4)
 * for the narrowest built-in role that includes the refused permission, at the project the
 * refused resource lives in (or the organisation). The request notifies everyone who can approve
 * it — the org's admins and owners, by email and in their notification centre — and an approval
 * creates a binding that expires on its own.
 */
export async function requestAccess(suggestion: RequestAccessSuggestion): Promise<boolean> {
	try {
		const response = await fetch('/api/v1/iam/access-requests', {
			method: 'POST',
			credentials: 'same-origin',
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			body: JSON.stringify(suggestion)
		});
		if (!response.ok) {
			const body = (await response.json().catch(() => ({}))) as { message?: unknown };
			toast.error(typeof body.message === 'string' ? body.message : 'Could not send the access request.');
			return false;
		}
		toast.success(
			`Access request sent. Your admins have been notified; you’ll hear back when someone approves ${suggestion.roleId} access.`
		);
		return true;
	} catch {
		toast.error('Could not send the access request. Check your connection and try again.');
		return false;
	}
}

/** A refusal's request suggestion, read defensively from a form failure or a 403 body. */
export function requestSuggestionFrom(data: unknown): RequestAccessSuggestion | undefined {
	if (typeof data !== 'object' || data === null) return undefined;
	const value = (data as { requestAccess?: unknown }).requestAccess;
	if (typeof value !== 'object' || value === null) return undefined;
	const suggestion = value as Partial<RequestAccessSuggestion>;
	if (typeof suggestion.roleId !== 'string' || typeof suggestion.reason !== 'string') return undefined;
	if (!suggestion.scope || typeof suggestion.durationSeconds !== 'number') return undefined;
	return suggestion as RequestAccessSuggestion;
}

/** Toast options that add a "Request access" button when the refusal carries a suggestion. */
export function requestAccessAction(data: unknown): { action: { label: string; onClick: () => void } } | undefined {
	const suggestion = requestSuggestionFrom(data);
	if (!suggestion) return undefined;
	return { action: { label: 'Request access', onClick: () => void requestAccess(suggestion) } };
}
