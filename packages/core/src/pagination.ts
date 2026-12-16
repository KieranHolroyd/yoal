import { InvalidCursorError, decodeCursor } from '@yoal/contracts';
import { CoreError } from './errors.ts';

/**
 * Decode a list route's `?cursor=` (docs/API.md §Pagination, D341). A missing cursor is the first
 * page (null); a malformed one, or one from another list, is a 400 `invalid_cursor`.
 */
export function pageCursor(scope: string, cursor: string | null | undefined, arity: number): Array<string | number> | null {
	if (!cursor) return null;
	try {
		return decodeCursor(scope, cursor, arity);
	} catch (error) {
		if (error instanceof InvalidCursorError) throw new CoreError('invalid_cursor', error.message, 400);
		throw error;
	}
}
