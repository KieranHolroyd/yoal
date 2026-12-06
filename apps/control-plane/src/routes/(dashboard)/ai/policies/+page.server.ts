import { fail } from '@sveltejs/kit';
import { aiPolicyCreateSchema, aiPolicyUpdateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { formString } from '../../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../../databases/_lib/forms.server.js';
import { attempt, routeChoices, safely } from '../_lib/area.server.js';
import type { Actions, PageServerLoad } from './$types';

/** Moderation, logging and size caps per organisation, project or key (docs/AI.md §9, AI17). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	const empty = { policies: [], projects: [], keys: [], choices: routeChoices(principal) };
	if (!aiArea.can.read) return empty;
	return {
		...empty,
		policies: safely(() => core.ai.products.listPolicies(principal), []),
		projects: safely(() => core.projects.list(principal), []).map((project) => ({
			id: project.id,
			slug: project.slug,
			name: project.name
		})),
		keys: safely(() => core.ai.gateway.listKeys(principal), [])
			.filter((key) => !key.revokedAt)
			.map((key) => ({ id: key.id, name: key.name, start: key.start }))
	};
};

const pick = <T extends string>(raw: string, allowed: readonly T[], fallback: T): T =>
	(allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;

function settings(data: FormData) {
	const threshold = optionalNumber(formString(data, 'threshold'));
	const maxImages = optionalNumber(formString(data, 'maxImages'));
	const maxPdfPages = optionalNumber(formString(data, 'maxPdfPages'));
	return {
		moderation: {
			input: pick(formString(data, 'moderationInput'), ['off', 'flag', 'block'] as const, 'off'),
			output: pick(formString(data, 'moderationOutput'), ['off', 'flag', 'block'] as const, 'off'),
			model: formString(data, 'moderationModel') || 'yoal/nsfw',
			...(threshold ? { threshold: threshold / 100 } : {})
		},
		logging: pick(formString(data, 'logging'), ['off', 'metadata', 'full'] as const, 'off'),
		...(maxImages ? { maxImages } : {}),
		...(maxPdfPages ? { maxPdfPages } : {})
	};
}

export const actions: Actions = {
	create: async ({ request, locals }) => {
		const data = await request.formData();
		const scope = pick(formString(data, 'scope'), ['org', 'project', 'key'] as const, 'org');
		const targetId =
			scope === 'project'
				? formString(data, 'project')
				: scope === 'key'
					? formString(data, 'key')
					: '';
		const input = {
			name: formString(data, 'name'),
			scope,
			targetId: targetId || null,
			...settings(data)
		};
		if (scope !== 'org' && !targetId) {
			return fail(400, {
				message: `Pick the ${scope} this policy applies to.`,
				fieldErrors: { targetId: 'Required.' }
			});
		}
		const parsed = aiPolicyCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const policy = core.ai.products.createPolicy(locals.principal!, parsed.data);
			return `Created the policy ${policy.name}. Gateways apply it within a few seconds.`;
		});
	},

	update: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const input = { name: formString(data, 'name') || undefined, ...settings(data) };
		const parsed = aiPolicyUpdateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const policy = core.ai.products.updatePolicy(locals.principal!, id, parsed.data);
			return `Saved ${policy.name}.`;
		});
	},

	delete: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const name = formString(data, 'name');
		return attempt(() => {
			core.ai.products.deletePolicy(locals.principal!, id);
			return `Deleted the policy ${name || id}.`;
		});
	}
};
