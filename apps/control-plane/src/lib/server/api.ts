import * as z from 'zod';
import { CoreError, ForbiddenError } from '@yoal/core';
import {
	DEFAULT_PAGE_LIMIT,
	InvalidCursorError,
	MAX_PAGE_LIMIT,
	apiErrorBody,
	clampPageLimit,
	summariseIssues,
} from '@yoal/contracts';
import { ZodError } from 'zod';
import { forbiddenExtras } from './forbidden';
import { currentRequestId, reportRequestError } from './server-errors';

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json; charset=utf-8', ...headers },
	});
}

export async function readJson<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
	let body: unknown;
	try {
		body = await request.json();
	} catch {
		throw new CoreError('invalid_json', 'Request body must be valid JSON', 400);
	}
	const parsed = schema.safeParse(body);
	if (!parsed.success) throw parsed.error;
	return parsed.data;
}

/**
 * An API error answer (docs/API.md §Errors, D340): `{ error, message, …extra, requestId }`, with
 * the request id from the request context. Every route error goes through here or through
 * `errorResponse`; `hooks.server.ts` brings anything else into the same shape.
 */
export function apiError(status: number, code: string, message?: string | null, extra: Record<string, unknown> = {}): Response {
	const requestId = currentRequestId();
	return json({ ...apiErrorBody(code, message, extra), ...(requestId ? { requestId } : {}) }, status);
}

/** 405 for a path that exists but does not take this method. `allow` fills the `Allow` header. */
export function methodNotAllowed(allow?: readonly string[]): Response {
	const response = apiError(405, 'method_not_allowed', allow?.length ? `Use ${allow.join(', ')} on this path.` : null);
	if (allow?.length) response.headers.set('allow', allow.join(', '));
	return response;
}

/** 404 with the envelope; `what` names the missing thing ("Deployment not found."). */
export function notFound(what?: string, extra: Record<string, unknown> = {}): Response {
	return apiError(404, 'not_found', what ? `${what} not found.` : null, extra);
}

/** 422 `validation` with a message (and optional per-field issues). */
export function validationError(message: string, issues?: Array<{ path: Array<string | number>; message: string }>): Response {
	return apiError(422, 'validation', message, issues?.length ? { issues } : {});
}

/**
 * `?limit=&cursor=` for a paginated list (docs/API.md §Pagination, D341). The cursor is passed to
 * core undecoded; core refuses a malformed one with 400 `invalid_cursor`.
 */
export function pageParams(url: URL, options: { defaultLimit?: number; maxLimit?: number } = {}): { limit: number; cursor: string | null } {
	return {
		limit: clampPageLimit(url.searchParams.get('limit'), options.defaultLimit ?? DEFAULT_PAGE_LIMIT, options.maxLimit ?? MAX_PAGE_LIMIT),
		cursor: url.searchParams.get('cursor') || null,
	};
}

export function errorResponse(error: unknown): Response {
	if (error instanceof ZodError) {
		const issues = error.issues.map((issue) => ({ path: issue.path.map((part) => (typeof part === 'number' ? part : String(part))), message: issue.message }));
		return apiError(422, 'validation', summariseIssues(issues), { issues });
	}
	// STEP-UP.md §6: a fresh verification is needed before this permission can be used. The client
	// recognises the shape, verifies (later slice) and retries the same request once.
	const stepUp = stepUpRequiredFrom(error);
	if (stepUp)
		return apiError(403, 'step_up_required', `Verify again to use ${stepUp.permission}.`, {
			permission: stepUp.permission,
			level: stepUp.level,
			...forbiddenExtras(error),
		});
	if (error instanceof ForbiddenError)
		return apiError(403, 'forbidden', error.message, { permission: error.permission, ...forbiddenExtras(error) });
	// `@yoal/contracts`' requirePermission throws its own ForbiddenError, which is not a CoreError.
	// Match it by name + permission so a missing permission is a 403 rather than a 500.
	const contractForbidden = forbiddenFromContracts(error);
	if (contractForbidden)
		return apiError(403, 'forbidden', contractForbidden.message, {
			permission: contractForbidden.permission,
			...forbiddenExtras(error),
		});
	if (error instanceof InvalidCursorError) return apiError(400, 'invalid_cursor', error.message);
	if (error instanceof CoreError)
		return apiError(error.status, error.code, error.message, {
			...(('suggestions' in error && Array.isArray(error.suggestions)) ? { suggestions: error.suggestions } : {}),
			// A core ValidationError carries zod issues; surface them like a request-body 422.
			...(('issues' in error && Array.isArray(error.issues) && error.issues.length)
				? { issues: (error.issues as Array<{ path?: unknown; message?: unknown }>).map((issue) => ({ path: issue.path ?? [], message: String(issue.message ?? '') })) }
				: {}),
		});
	if (error instanceof Response) return error;
	console.error('[api]', error);
	// Errors → Server errors; the id lets a caller quote the failure to an admin.
	const errorId = reportRequestError(error, { source: 'api' });
	return apiError(500, 'internal', 'Internal server error', errorId ? { errorId } : {});
}

/**
 * `@yoal/contracts`' `StepUpRequiredError` is not a `CoreError`, so identify it by its class name
 * and required `permission`/`level` fields (the same treatment as `forbiddenFromContracts`).
 */
function stepUpRequiredFrom(
	error: unknown,
): { permission: string; level: 'window' | 'always' } | null {
	if (typeof error !== 'object' || error === null) return null;
	const candidate = error as { name?: unknown; permission?: unknown; level?: unknown };
	if (candidate.name !== 'StepUpRequiredError' || typeof candidate.permission !== 'string') return null;
	return {
		permission: candidate.permission,
		level: candidate.level === 'always' ? 'always' : 'window',
	};
}

/**
 * `@yoal/contracts`' ForbiddenError is a separate class from `@yoal/core`'s. Identify it by its
 * class name and required `permission` property instead of relying on `instanceof`.
 */
function forbiddenFromContracts(
	error: unknown,
): { permission: string; message: string } | null {
	if (typeof error !== 'object' || error === null) return null;
	const candidate = error as { name?: unknown; permission?: unknown; message?: unknown };
	if (candidate.name !== 'ForbiddenError' || typeof candidate.permission !== 'string') return null;
	return {
		permission: candidate.permission,
		message:
			typeof candidate.message === 'string'
				? candidate.message
				: `Missing permission ${candidate.permission}`,
	};
}

/** Wrap a handler so every error becomes a consistent JSON response. */
export function route<T>(handler: () => Promise<T> | T): Promise<Response> {
	return Promise.resolve()
		.then(handler)
		.then((value) => (value instanceof Response ? value : json(value)))
		.catch(errorResponse);
}
