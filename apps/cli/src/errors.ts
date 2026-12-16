/**
 * Error types shared by the CLI. Everything thrown intentionally is a `CliError` so
 * `main.ts` can print a clean message and exit 1 instead of dumping a stack trace.
 */

export class CliError extends Error {
	readonly code: string;
	readonly exitCode: number;
	readonly suggestions: string[];
	readonly details?: unknown;

	constructor(
		message: string,
		options: { code?: string; exitCode?: number; suggestions?: string[]; details?: unknown; cause?: unknown } = {},
	) {
		super(message, { cause: options.cause });
		this.name = 'CliError';
		this.code = options.code ?? 'error';
		this.exitCode = options.exitCode ?? 1;
		this.suggestions = options.suggestions ?? [];
		this.details = options.details;
	}
}

export class UsageError extends CliError {
	constructor(message: string) {
		super(message, { code: 'usage' });
		this.name = 'UsageError';
	}
}

export class ConfigError extends CliError {
	constructor(message: string, options: { cause?: unknown; suggestions?: string[] } = {}) {
		super(message, { code: 'config', cause: options.cause, suggestions: options.suggestions });
		this.name = 'ConfigError';
	}
}

/**
 * Ids a server error can be quoted by (D331), read from the response body: `requestId` (every
 * `/api/v1` error carries one, matching its `x-request-id` header) and `errorId` (a 5xx recorded
 * under **Server errors**). Both the flat envelope (`{ error: 'internal', message, requestId,
 * errorId }`) and one nested under `error` are read, so older and newer servers both work.
 */
export function errorIdsFromBody(body: unknown): { requestId?: string; errorId?: string } {
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
	const record = body as Record<string, unknown>;
	const nested =
		typeof record.error === 'object' && record.error !== null && !Array.isArray(record.error)
			? (record.error as Record<string, unknown>)
			: undefined;
	const pick = (...keys: string[]): string | undefined => {
		for (const source of [record, nested]) {
			if (!source) continue;
			for (const key of keys) {
				const value = source[key];
				if (typeof value === 'string' && value.trim()) return value.trim();
			}
		}
		return undefined;
	};
	const requestId = pick('requestId', 'request_id');
	const errorId = pick('errorId', 'error_id');
	return { ...(requestId ? { requestId } : {}), ...(errorId ? { errorId } : {}) };
}

/** The one id to quote to an admin: the recorded error when there is one, else the request. */
export function errorReferenceFromBody(body: unknown): string | undefined {
	const ids = errorIdsFromBody(body);
	return ids.errorId ?? ids.requestId;
}

export class ApiError extends CliError {
	readonly status: number;
	readonly method: string;
	readonly url: string;
	/** The request's id: the body's `requestId`, else the `x-request-id` header. */
	readonly requestId?: string;
	/** The recorded server error's id (`errorId`), present on a 5xx the server logged. */
	readonly errorId?: string;
	readonly body?: unknown;

	constructor(
		message: string,
		options: {
			status: number;
			method: string;
			url: string;
			code?: string;
			suggestions?: string[];
			requestId?: string;
			body?: unknown;
		},
	) {
		super(message, {
			code: options.code ?? `http_${options.status}`,
			suggestions: options.suggestions,
			details: options.body,
		});
		this.name = 'ApiError';
		this.status = options.status;
		this.method = options.method;
		this.url = options.url;
		const ids = errorIdsFromBody(options.body);
		this.requestId = ids.requestId ?? options.requestId;
		this.errorId = ids.errorId;
		this.body = options.body;
	}

	/** What to quote to an admin: the error id when the server recorded one, else the request id. */
	get reference(): string | undefined {
		return this.errorId ?? this.requestId;
	}
}
