import { error, fail, redirect } from '@sveltejs/kit';
import { CoreError, NotFoundError } from '@yoal/core';
import { core } from '#lib/server/core.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * One flow run (D466): its status, what it waits for, the step timeline from `flow_steps`, and
 * cancel or retry when the caller may. Every check lives in `core.flows`: a run of another org, or
 * one without its read permission, is a 404 so its id never leaks.
 */
export const load: PageServerLoad = ({ locals, params, depends }) => {
	depends('app:flow-run');
	const principal = locals.principal!;
	try {
		const run = core.flows.get(principal, params.id, { steps: true });
		return {
			run,
			actions: core.flows.actions(principal, params.id),
			subject: core.flows.subjectLink(run),
			crumbLabel: run.title
		};
	} catch (cause) {
		if (cause instanceof NotFoundError) error(404, 'No such run, or it is not yours to see.');
		throw cause;
	}
};

function refused(cause: unknown) {
	if (cause instanceof CoreError) return fail(cause.status, { message: cause.message });
	throw cause;
}

export const actions: Actions = {
	cancel: ({ locals, params }) => {
		const principal = locals.principal!;
		try {
			const run = core.flows.cancel(principal, params.id);
			core.audit.record({
				principal,
				action: 'flow.cancel',
				resource: 'flow',
				resourceId: params.id,
				result: 'ok'
			});
			return {
				success:
					run.status === 'cancelled'
						? 'Run cancelled.'
						: 'Cancel requested. The run stops when the process holding it lets go.'
			};
		} catch (cause) {
			core.audit.record({
				principal,
				action: 'flow.cancel',
				resource: 'flow',
				resourceId: params.id,
				result: 'error',
				error: (cause as Error).message
			});
			return refused(cause);
		}
	},
	/** A new run with the same values (user-startable kinds only); the engine never rewinds a run. */
	retry: ({ locals, params }) => {
		const principal = locals.principal!;
		let id: string;
		try {
			id = core.flows.retry(principal, params.id).id;
		} catch (cause) {
			return refused(cause);
		}
		core.audit.record({
			principal,
			action: 'flow.retry',
			resource: 'flow',
			resourceId: id,
			args: { from: params.id },
			result: 'ok'
		});
		redirect(303, `/runs/${encodeURIComponent(id)}`);
	}
};
