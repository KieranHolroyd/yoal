import { fail, redirect } from '@sveltejs/kit';
import { flowStatuses, isTerminalFlow, type FlowStatus } from '@yoal/contracts';
import { CoreError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import type { Actions, PageServerLoad } from './$types';

const STATUSES = ['all', 'active', ...flowStatuses] as const;
type StatusFilter = (typeof STATUSES)[number];
const SHOWN = 100;

/**
 * Flow runs (docs/FLOWS.md §5, D466): the durable multi-step changes behind database moves, node
 * rollouts and the like, newest first. `core.flows` applies the org, each run's read permission,
 * and keeps org-less platform runs to platform admins; a platform admin may also ask for every
 * organisation's runs (`?scope=all`). Filters are query parameters so a filtered list can be linked.
 */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const statusParam = url.searchParams.get('status') ?? 'all';
	const status: StatusFilter = (STATUSES as readonly string[]).includes(statusParam)
		? (statusParam as StatusFilter)
		: 'all';
	const kinds = core.flows.kindViews();
	const kindParam = url.searchParams.get('kind');
	const kind = kinds.some((entry) => entry.kind === kindParam) ? kindParam : null;
	const platformAdmin = principal.platformAdmin === true;
	const allOrgs = platformAdmin && url.searchParams.get('scope') === 'all';

	const listed = core.flows.list(principal, {
		kind: kind ?? undefined,
		status: status === 'all' || status === 'active' ? undefined : (status as FlowStatus),
		allOrgs,
		// "active" is filtered here, so read past finished runs.
		limit: 200
	});
	const runs = (status === 'active' ? listed.filter((run) => !isTerminalFlow(run.status)) : listed)
		.slice(0, SHOWN)
		.map(({ result: _result, steps: _steps, ...run }) => run);

	// Every organisation's runs: name the org on each row (platform admins only).
	const orgNames: Record<string, string> = {};
	if (allOrgs)
		for (const id of new Set(
			runs.map((run) => run.orgId).filter((id): id is string => id !== null)
		))
			try {
				const row = core.ctx.sqlite
					.query<{ name: string }, [string]>('SELECT name FROM organization WHERE id = ?')
					.get(id);
				if (row) orgNames[id] = row.name;
			} catch {
				/* the id is shown instead */
			}

	return {
		filters: { status, kind, scope: allOrgs ? ('all' as const) : ('org' as const) },
		runs,
		orgNames,
		shown: SHOWN,
		kinds: kinds.map(({ kind: id, title }) => ({ kind: id, title })),
		startable: core.flows.startableKinds(principal),
		platformAdmin
	};
};

export const actions: Actions = {
	/** Start a user-startable flow kind (D466); only kinds that opt in, with their start permission. */
	start: async ({ locals, request }) => {
		const principal = locals.principal!;
		const form = await request.formData();
		const kind = String(form.get('kind') ?? '');
		const values: Record<string, string> = {};
		for (const [name, value] of form)
			if (name.startsWith('field.') && typeof value === 'string')
				values[name.slice('field.'.length)] = value;
		let id: string;
		try {
			id = core.flows.startAs(principal, kind, values).id;
		} catch (error) {
			core.audit.record({
				principal,
				action: 'flow.start',
				resource: 'flow',
				args: { kind },
				result: 'error',
				error: (error as Error).message
			});
			if (error instanceof CoreError) return fail(error.status, { kind, message: error.message });
			throw error;
		}
		core.audit.record({
			principal,
			action: 'flow.start',
			resource: 'flow',
			resourceId: id,
			args: { kind },
			result: 'ok'
		});
		redirect(303, `/runs/${encodeURIComponent(id)}`);
	}
};
