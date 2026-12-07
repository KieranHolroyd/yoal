import { hasPermission, type LogScopeRef } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/**
 * The AI area's logs (docs/AI.md §10): the org's gateway lines (`ai:<orgId>`) plus every dedicated
 * model server the viewer may read (`ai:<ais_…>`), output and lifecycle lines alike.
 */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	const canRead = hasPermission(principal, 'logs:read');
	let scopes: LogScopeRef[] = [];
	if (aiArea.can.read && canRead) {
		try {
			scopes = core.logExplorer
				.readableScopes(principal)
				.filter((scope) => scope.kind === 'ai' && !scope.deleted)
				.map((scope) => ({ kind: scope.kind, id: scope.id }));
		} catch {
			scopes = [];
		}
	}
	return { scopes, canRead };
};
