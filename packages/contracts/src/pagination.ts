import * as z from 'zod';

/**
 * Cursor pagination for REST list routes (docs/API.md §Pagination, D341). A list answers its
 * usual key (`deployments`, `runs`, …) plus `nextCursor`; passing that back as `?cursor=` returns
 * the next (older) page. `nextCursor` is null on the last page. Cursors are opaque: a base64url
 * keyset position (`[createdAt, id]` and the like), so a page stays stable while new rows arrive
 * at the top. A malformed cursor is a 400 `invalid_cursor`.
 */

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;

const cursorText = z.string().min(1).max(512).regex(/^[A-Za-z0-9_-]+$/, 'Cursors are opaque base64url strings');

/** `?limit=&cursor=` for a list route; `limit` is clamped by each route to its own maximum. */
export const pageQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(500).optional().describe('Page size; each route clamps it to its maximum'),
	cursor: cursorText.optional().describe('`nextCursor` from the previous page'),
});
export type PageQuery = z.infer<typeof pageQuerySchema>;

/** The field every paginated answer adds next to its list. */
export const pageInfoSchema = z.object({
	nextCursor: z.string().nullable().describe('Pass as `?cursor=` for the next page; null on the last page'),
});
export type PageInfo = z.infer<typeof pageInfoSchema>;

/** One keyset position: the sort key values of the last row returned. */
export type CursorKey = ReadonlyArray<string | number>;

/** Raised for a cursor that does not decode; surfaces map it to 400 `invalid_cursor`. */
export class InvalidCursorError extends Error {
	readonly code = 'invalid_cursor';
	readonly status = 400;
	constructor(message = 'That cursor is not valid. Start again without one.') {
		super(message);
		this.name = 'InvalidCursorError';
	}
}

function toBase64Url(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text: string): string {
	const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
	const binary = atob(padded);
	const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
	return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Encode a keyset position. `scope` names the list (`deployments`, `cron-runs`) so a cursor from
 * one list is refused by another instead of silently skipping rows.
 */
export function encodeCursor(scope: string, key: CursorKey): string {
	return toBase64Url(JSON.stringify({ v: 1, s: scope, k: key }));
}

/** Decode a cursor made by `encodeCursor` for the same `scope` and key arity, or throw. */
export function decodeCursor(scope: string, cursor: string, arity: number): Array<string | number> {
	if (!cursorText.safeParse(cursor).success) throw new InvalidCursorError();
	let parsed: unknown;
	try {
		parsed = JSON.parse(fromBase64Url(cursor));
	} catch {
		throw new InvalidCursorError();
	}
	const value = parsed as { v?: unknown; s?: unknown; k?: unknown };
	if (
		!value ||
		value.v !== 1 ||
		value.s !== scope ||
		!Array.isArray(value.k) ||
		value.k.length !== arity ||
		!value.k.every((part) => typeof part === 'string' || (typeof part === 'number' && Number.isFinite(part)))
	)
		throw new InvalidCursorError();
	return value.k as Array<string | number>;
}

/** Clamp a requested page size: missing or invalid → `fallback`, then 1…`max`. */
export function clampPageLimit(raw: unknown, fallback = DEFAULT_PAGE_LIMIT, max = MAX_PAGE_LIMIT): number {
	const value = typeof raw === 'string' ? (raw.trim() ? Number(raw) : Number.NaN) : Number(raw ?? Number.NaN);
	const limit = Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
	return Math.max(1, Math.min(limit, max));
}

/**
 * Turn a `limit + 1` probe into one page: the first `limit` rows and, when the extra row exists,
 * the cursor of the last row kept.
 */
export function paginate<T>(
	rows: T[],
	limit: number,
	scope: string,
	keyOf: (row: T) => CursorKey,
): { items: T[]; nextCursor: string | null } {
	const items = rows.slice(0, limit);
	const last = items.at(-1);
	return { items, nextCursor: rows.length > limit && last !== undefined ? encodeCursor(scope, keyOf(last)) : null };
}
