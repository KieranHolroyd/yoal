import { CoreError } from '@yoal/core';

/**
 * True when a load-time failure is a refused permission (the platform-admin gate throws a
 * `CoreError` with code `forbidden`), and not a real fault such as a SQLite or range error.
 * Contracts' `ForbiddenError` is a different class, so it is matched by name too.
 */
export function isDeniedError(error: unknown): boolean {
	if (error instanceof CoreError) return error.code === 'forbidden';
	return typeof error === 'object' && error !== null && (error as { name?: unknown }).name === 'ForbiddenError';
}
