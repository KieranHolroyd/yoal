import { describeForbidden, forbiddenMessage, type ForbiddenDetails, type ResourceRef, type ScopeRef } from '@yoal/contracts';

export class CoreError extends Error {
	readonly code: string;
	readonly status: number;
	constructor(code: string, message: string, status = 400) {
		super(message);
		this.name = 'CoreError';
		this.code = code;
		this.status = status;
	}
}

export class NotFoundError extends CoreError {
	constructor(what: string) {
		super('not_found', `${what} not found`, 404);
	}
}

export class ConflictError extends CoreError {
	constructor(message: string, readonly suggestions: string[] = []) {
		super('conflict', message, 409);
	}
}

/**
 * A deploy that started before a newer one of the same app had already landed. It is refused
 * instead of applied, so an app only ever runs its latest deploy (docs/COMPOSE.md, "Latest wins").
 */
export class SupersededError extends CoreError {
	constructor(message: string) {
		super('superseded', message, 409);
		this.name = 'SupersededError';
	}
}

export class ValidationError extends CoreError {
	constructor(message: string, readonly issues: unknown[] = []) {
		super('validation', message, 422);
	}
}

export class QuotaError extends CoreError {
	constructor(message: string) {
		super('quota_exceeded', message, 409);
	}
}

export class UnauthorizedError extends CoreError {
	constructor(message = 'Authentication required') {
		super('unauthorized', message, 401);
	}
}

export class RateLimitError extends CoreError {
	constructor(message: string) {
		super('rate_limited', message, 429);
	}
}

/**
 * A refused permission. `details` (D480) carries the plain label, the built-in roles that include
 * the permission, the caller's role and a hint; the REST and form layers add it to the 403 body.
 * Older call sites pass a sentence instead of a permission string; that sentence stays the message
 * and no details are built for it.
 */
export class ForbiddenError extends CoreError {
	readonly details: ForbiddenDetails | null;
	constructor(
		readonly permission: string,
		readonly reason?: string,
		readonly via?: string,
		context: { role?: string; resource?: ResourceRef | ScopeRef } = {},
	) {
		const sentence = /\s/.test(permission);
		const details = sentence
			? null
			: describeForbidden({ permission, reason, role: context.role, resource: context.resource });
		super('forbidden', details ? forbiddenMessage(details) : permission, 403);
		this.details = details;
	}
}
