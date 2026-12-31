import { fail } from '@sveltejs/kit';
import {
	emailRouteCreateSchema,
	emailRouteUpdateSchema,
	type EmailDomainView,
	type EmailRouteView
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formBoolean, formString, toFormFailure } from '../../_lib/errors.js';
import { fieldErrorsFrom } from '../../databases/_lib/forms.server.js';
import type { Actions, PageServerLoad } from './$types';

/** The addresses that receive mail, and what happens to it (docs/EMAIL.md §6, D538). */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	let domains: Array<Pick<EmailDomainView, 'name' | 'status' | 'receiving'>> = [];
	let routes: EmailRouteView[] = [];
	let denied = false;
	try {
		domains = core.email
			.listDomains(principal)
			.map(({ name, status, receiving }) => ({ name, status, receiving }));
		routes = core.email.inbound.listRoutes(principal);
	} catch {
		denied = true;
	}
	const wanted = url.searchParams.get('domain');
	const domain = domains.some((entry) => entry.name === wanted) ? wanted : null;
	return {
		denied,
		domains,
		domain,
		routes: domain ? routes.filter((route) => route.domain === domain) : routes
	};
};

/** One address per line, or separated by commas or spaces. */
function targets(raw: string): string[] {
	return raw.split(/[\s,;]+/).filter(Boolean);
}

/** Field errors keyed by form field: `forwardTo.0` and friends belong to one text box. */
function invalid(issues: Array<{ path: PropertyKey[]; message: string }>) {
	return {
		message: 'Check the highlighted fields.',
		fieldErrors: fieldErrorsFrom(
			issues.map((issue) => ({ ...issue, path: issue.path.slice(0, 1) }))
		)
	};
}

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const form = await request.formData();
		const local = formBoolean(form, 'catchAll') ? '*' : formString(form, 'localPart');
		const parsed = emailRouteCreateSchema.safeParse({
			address: `${local}@${formString(form, 'domain')}`,
			keep: formBoolean(form, 'keep'),
			forwardTo: targets(formString(form, 'forwardTo')),
			description: formString(form, 'description')
		});
		if (!parsed.success) return fail(400, invalid(parsed.error.issues));
		try {
			const { route, warning } = await core.email.inbound.createRoute(
				locals.principal!,
				parsed.data
			);
			return { success: `${route.address} is set up.`, warning };
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	update: async ({ request, locals }) => {
		const form = await request.formData();
		const parsed = emailRouteUpdateSchema.safeParse({
			keep: formBoolean(form, 'keep'),
			forwardTo: targets(formString(form, 'forwardTo')),
			description: formString(form, 'description')
		});
		if (!parsed.success) return fail(400, invalid(parsed.error.issues));
		try {
			const { route, warning } = await core.email.inbound.updateRoute(
				locals.principal!,
				formString(form, 'id'),
				parsed.data
			);
			return { success: `${route.address} saved.`, warning };
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	enabled: async ({ request, locals }) => {
		const form = await request.formData();
		const enabled = formBoolean(form, 'enabled');
		try {
			const { route } = await core.email.inbound.updateRoute(
				locals.principal!,
				formString(form, 'id'),
				{ enabled }
			);
			return {
				success: enabled
					? `${route.address} accepts mail again.`
					: `${route.address} is off; mail to it is refused.`
			};
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
	},

	resend: async ({ request, locals }) => {
		const address = formString(await request.formData(), 'address');
		if (!address) return fail(400, { message: 'An address is required.' });
		try {
			await core.email.addSandboxAddress(locals.principal!, { address });
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		return { success: `A new link went to ${address}; earlier links no longer work.` };
	},

	delete: async ({ request, locals }) => {
		try {
			core.email.inbound.deleteRoute(
				locals.principal!,
				formString(await request.formData(), 'id')
			);
		} catch (caught) {
			return fail(failStatus(caught), toFormFailure(caught));
		}
		return { success: 'Address deleted. The mail it received stays in the inbox.' };
	}
};
