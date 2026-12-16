import * as z from 'zod';

/**
 * The REST API's one error envelope (docs/API.md §Errors, D340). Every `/api/v1` error answer has
 * a string `error` code and a human `message`, plus the request's `requestId` (also sent as the
 * `x-request-id` header). Older fields stay where clients read them: `issues` on validation
 * errors, `permission` on 403s, `suggestions` on conflicts and `errorId` (the Errors → Server
 * errors issue) on unexpected 5xx answers. Anything else a route adds stays at the top level.
 */
export const apiErrorIssueSchema = z.object({
	path: z.array(z.union([z.string(), z.number()])),
	message: z.string(),
});
export type ApiErrorIssue = z.infer<typeof apiErrorIssueSchema>;

export const apiErrorSchema = z.looseObject({
	/** Stable, machine-readable code (`not_found`, `validation`, `conflict`, `internal`, …). */
	error: z.string().min(1),
	/** One sentence for a person. Never empty. */
	message: z.string().min(1),
	/** Structured extra detail a route chooses to share. */
	details: z.record(z.string(), z.unknown()).optional(),
	/** Validation problems, one per field (422 `validation`). */
	issues: z.array(apiErrorIssueSchema).optional(),
	/** The request's id, as in the `x-request-id` response header. */
	requestId: z.string().optional(),
	/** The recorded server-error issue for an unexpected failure (kept for existing clients). */
	errorId: z.string().optional(),
});
export type ApiError = z.infer<typeof apiErrorSchema>;

/** The codes the API answers with most often; routes may add their own, more specific ones. */
export const apiErrorCodes = [
	'bad_request',
	'invalid_json',
	'invalid_cursor',
	'unauthorized',
	'forbidden',
	'step_up_required',
	'not_found',
	'method_not_allowed',
	'conflict',
	'gone',
	'precondition_failed',
	'payload_too_large',
	'validation',
	'rate_limited',
	'internal',
	'not_implemented',
	'unavailable',
] as const;
export type ApiErrorCode = (typeof apiErrorCodes)[number];

const CODE_BY_STATUS: Record<number, ApiErrorCode | string> = {
	400: 'bad_request',
	401: 'unauthorized',
	403: 'forbidden',
	404: 'not_found',
	405: 'method_not_allowed',
	406: 'not_acceptable',
	408: 'timeout',
	409: 'conflict',
	410: 'gone',
	412: 'precondition_failed',
	413: 'payload_too_large',
	415: 'unsupported_media_type',
	422: 'validation',
	423: 'locked',
	428: 'precondition_required',
	429: 'rate_limited',
	500: 'internal',
	501: 'not_implemented',
	502: 'bad_gateway',
	503: 'unavailable',
	504: 'timeout',
};

const MESSAGE_BY_CODE: Record<string, string> = {
	bad_request: 'The request is not valid.',
	invalid_json: 'Request body must be valid JSON.',
	invalid_cursor: 'That cursor is not valid. Start again without one.',
	unauthorized: 'Sign in or send a valid API key.',
	forbidden: 'You do not have permission to do that.',
	step_up_required: 'Verify again before using this permission.',
	not_found: 'Not found.',
	method_not_allowed: 'This method is not allowed on this path.',
	not_acceptable: 'The requested representation is not available.',
	conflict: 'The request conflicts with the current state.',
	gone: 'This resource is gone.',
	precondition_failed: 'A precondition failed; read the resource again and retry.',
	precondition_required: 'This request needs a precondition header.',
	payload_too_large: 'The request body is too large.',
	unsupported_media_type: 'Unsupported content type.',
	validation: 'The request is not valid.',
	locked: 'The resource is locked.',
	rate_limited: 'Too many requests. Slow down and retry.',
	internal: 'Internal server error.',
	not_implemented: 'Not implemented.',
	bad_gateway: 'An upstream service failed.',
	unavailable: 'The service is unavailable. Retry shortly.',
	timeout: 'The request timed out.',
};

/** `server_error` (OAuth wording) and `internal` mean the same thing in the REST API (D340). */
const CODE_ALIASES: Record<string, string> = { server_error: 'internal', internal_error: 'internal' };

/** The default code for an HTTP status (`error` when a body has none). */
export function apiErrorCodeForStatus(status: number): string {
	return CODE_BY_STATUS[status] ?? (status >= 500 ? 'internal' : 'bad_request');
}

/** The default sentence for a code, so `message` is never missing. */
export function apiErrorMessageFor(code: string, status?: number): string {
	return MESSAGE_BY_CODE[code] ?? MESSAGE_BY_CODE[apiErrorCodeForStatus(status ?? 400)] ?? 'The request failed.';
}

/** Summarise validation issues as one line: `name: Too short; files.0.path: Required` (at most 3). */
export function summariseIssues(issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey> | unknown; message?: unknown }>): string {
	const parts = issues.slice(0, 3).map((issue) => {
		const path = Array.isArray(issue.path) ? issue.path.map(String).join('.') : '';
		const message = typeof issue.message === 'string' ? issue.message : 'Invalid value';
		return path ? `${path}: ${message}` : message;
	});
	const more = issues.length > 3 ? ` (and ${issues.length - 3} more)` : '';
	return parts.length ? `Invalid request: ${parts.join('; ')}${more}` : apiErrorMessageFor('validation');
}

/**
 * Build an error body. `extra` keeps route-specific fields (`permission`, `suggestions`, `path`,
 * …) at the top level, where existing clients read them.
 */
export function apiErrorBody(
	code: string,
	message?: string | null,
	extra: Record<string, unknown> = {},
): ApiError {
	const error = CODE_ALIASES[code] ?? code;
	return {
		...extra,
		error,
		message: message && message.trim() ? message : apiErrorMessageFor(error),
	};
}

/**
 * Bring any error body an API route produced into the envelope: fill a missing `error` from the
 * status, a missing `message` from `error_description`/`detail`/the issues/the code, fold
 * `server_error` into `internal`, and stamp the request id. Fields already present are kept.
 * A non-object body (text, an array) becomes the message of a fresh envelope.
 */
export function normalizeApiError(body: unknown, status: number, requestId?: string | null): ApiError {
	const record: Record<string, unknown> =
		body && typeof body === 'object' && !Array.isArray(body) ? { ...(body as Record<string, unknown>) } : {};
	if (!(body && typeof body === 'object' && !Array.isArray(body)) && typeof body === 'string' && body.trim())
		record.message = body.trim().slice(0, 500);

	// A nested `{ error: { code, message } }` is flattened; its other fields become details.
	if (record.error && typeof record.error === 'object' && !Array.isArray(record.error)) {
		const nested = record.error as Record<string, unknown>;
		const { code, message, ...rest } = nested;
		record.error = typeof code === 'string' ? code : undefined;
		if (typeof record.message !== 'string' && typeof message === 'string') record.message = message;
		if (Object.keys(rest).length && record.details === undefined) record.details = rest;
	}

	const rawCode = typeof record.error === 'string' && record.error.trim() ? record.error : apiErrorCodeForStatus(status);
	const code = CODE_ALIASES[rawCode] ?? rawCode;
	let message = typeof record.message === 'string' && record.message.trim() ? record.message : undefined;
	message ??= typeof record.error_description === 'string' && record.error_description.trim() ? record.error_description : undefined;
	message ??= typeof record.detail === 'string' && record.detail.trim() ? record.detail : undefined;
	if (!message && Array.isArray(record.issues) && record.issues.length)
		message = summariseIssues(record.issues as Array<{ path?: unknown; message?: unknown }>);
	message ??= apiErrorMessageFor(code, status);

	const out: ApiError = { ...record, error: code, message };
	if (requestId && typeof out.requestId !== 'string') out.requestId = requestId;
	return out;
}
