import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { ValidationError } from '@yoal/core';

function prNumber(raw: string): number {
	const number = Number(raw);
	if (!Number.isInteger(number) || number < 1) throw new ValidationError('Use the pull request number, e.g. 42.');
	return number;
}

/** One pull request preview. DELETE tears it down now (the next push builds it again). */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		return core.previews.get(principal, project, prNumber(event.params.number));
	});

export const DELETE: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const project = core.projects.requireRow(principal, event.params.slug);
		return core.previews.remove(principal, project, prNumber(event.params.number));
	});
