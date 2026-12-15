import { fail, redirect } from '@sveltejs/kit';
import { accessModes, runtimes, type OperationView } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formRawString, formString, toFormFailure } from '../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	// Old links opened a template dialog here; templates now have their own pages.
	const template = url.searchParams.get('template');
	if (template !== null) redirect(307, template ? `/new/${encodeURIComponent(template)}` : '/new');
	// Functions are their own product (D110): list and create them under /functions.
	if (url.searchParams.get('runtime') === 'function')
		redirect(307, url.searchParams.get('new') === '1' ? '/functions/new' : '/functions');
	const view =
		url.searchParams.get('view') === 'trash' ? ('trash' as const) : ('projects' as const);
	let capacity: Awaited<ReturnType<typeof core.workloads.capacity>> = [];
	if (core.ctx.platformIam.canView(principal)) {
		try {
			capacity = core.workloads.capacity(principal);
		} catch {
			// Platform capacity is a nicety for admins; project creation still works without it.
		}
	}
	// Bulk actions come from the registry, already filtered to what this viewer may run.
	const actions = core.operations
		.actions(principal)
		.filter((action) => action.appliesTo === 'projects' || action.appliesTo === 'trash');
	// Resume the progress card if the viewer reloads while one of their bulk actions runs.
	let activeBulk: OperationView | null = null;
	try {
		activeBulk =
			core.operations
				.list(principal, { kind: 'bulk', status: 'applying', limit: 10 })
				// Blueprint runs are bulk operations too, but they are followed on /new/blueprint.
				.find(
					(operation) =>
						operation.actor.id === principal.userId && operation.action !== 'blueprint.apply'
				) ?? null;
	} catch {
		// History needs project:read; without it there is nothing to resume.
	}
	let templates: ReturnType<typeof core.templates.list> = [];
	try {
		templates = core.templates.list(principal);
	} catch {
		// No project:read; the catalog is simply hidden.
	}
	const allProjects = core.projects
		.list(principal, { includeDeleted: true })
		.filter((project) => project.runtime !== 'function');
	return {
		view,
		templates,
		projects: allProjects.filter((project) => project.deletedAt === null),
		trash: allProjects.filter((project) => project.deletedAt !== null),
		capacity,
		actions,
		activeBulk
	};
};

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const values = {
			name: formString(data, 'name'),
			slug: formString(data, 'slug'),
			runtime: formString(data, 'runtime') || 'static',
			placement: formString(data, 'placement') || 'edge',
			productionAccess: formString(data, 'productionAccess') || 'public',
			previewAccess: formString(data, 'previewAccess') || 'platform'
		};

		const fieldErrors: Record<string, string> = {};
		if (!values.name) fieldErrors.name = 'Give the project a name.';
		else if (values.name.length > 120)
			fieldErrors.name = 'Keep the name to 120 characters or fewer.';
		if (values.slug && !/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(values.slug)) {
			fieldErrors.slug =
				'Use 3–40 lowercase letters, digits and single hyphens; start and end with a letter or digit.';
		}
		if (!(accessModes as readonly string[]).includes(values.productionAccess)) {
			fieldErrors.productionAccess = 'Choose a valid production access mode.';
		}
		if (!(accessModes as readonly string[]).includes(values.previewAccess)) {
			fieldErrors.previewAccess = 'Choose a valid preview access mode.';
		}
		const password = formRawString(data, 'password');
		const wantsPassword = values.productionAccess === 'password' || values.previewAccess === 'password';
		if (wantsPassword && password.length < 8) {
			fieldErrors.password = 'Use at least 8 characters for password mode.';
		}
		if (!(runtimes as readonly string[]).includes(values.runtime)) {
			fieldErrors.runtime = 'Choose a valid runtime.';
		} else if (values.runtime === 'function') {
			fieldErrors.runtime = 'Create functions from Functions → New function.';
		}
		if (!values.placement) fieldErrors.placement = 'Choose a placement.';

		if (Object.keys(fieldErrors).length > 0) {
			return fail(400, { message: 'Check the highlighted fields.', fieldErrors, values });
		}

		let project: Awaited<ReturnType<typeof core.projects.create>>;
		try {
			project = await core.projects.create(principal, {
				name: values.name,
				slug: values.slug || undefined,
				runtime: values.runtime as (typeof runtimes)[number],
				placement: values.placement,
				productionAccess: values.productionAccess as (typeof accessModes)[number],
				previewAccess: values.previewAccess as (typeof accessModes)[number],
				...(wantsPassword ? { password } : {})
			});
		} catch (error) {
			const failure = toFormFailure(error);
			return fail(failStatus(error), { ...failure, values });
		}

		redirect(303, `/projects/${project.slug}`);
	},

	delete: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const slug = formString(data, 'slug');
		if (!slug) return fail(400, { message: 'Missing project slug.' });

		try {
			await core.projects.softDelete(principal, slug);
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}

		return {
			success: `“${slug}” moved to the trash. It is kept for ${core.policies.get().trashDays} days before permanent deletion.`
		};
	},

	restore: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const slug = formString(data, 'slug');
		if (!slug) return fail(400, { message: 'Missing project slug.' });

		try {
			await core.projects.restore(principal, slug);
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}

		return { success: `“${slug}” restored.` };
	}
};
