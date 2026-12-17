import { fail } from '@sveltejs/kit';
import { aiUploadRuleCreateSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { formBoolean, formString } from '../../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../../databases/_lib/forms.server.js';
import { attempt, loadAiFlowInsights, routeChoices, safely } from '../_lib/area.server.js';
import { emptyAiFlowInsights } from '../_lib/ai.js';
import type { Actions, PageServerLoad } from './$types';

/** Upload rules that check new bucket objects, and batch jobs (docs/AI.md §10, AI23–AI24). */
export const load: PageServerLoad = async ({ locals, parent }) => {
	const principal = locals.principal!;
	const { aiArea } = await parent();
	const empty = {
		rules: [],
		runs: [],
		jobs: [],
		storages: [],
		choices: routeChoices(principal),
		insights: emptyAiFlowInsights()
	};
	if (!aiArea.can.read) return empty;
	return {
		...empty,
		rules: safely(() => core.ai.products.listUploadRules(principal), []),
		runs: safely(() => core.ai.products.listUploadRuns(principal, undefined, 50), []),
		jobs: safely(() => core.ai.products.listJobs(principal, 50), []),
		storages: safely(() => core.storage.list(principal), []).map((storage) => ({
			name: storage.name,
			buckets: storage.buckets.map((bucket) => bucket.name)
		})),
		insights: await loadAiFlowInsights(principal, { logLimit: 15 })
	};
};

export const actions: Actions = {
	createRule: async ({ request, locals }) => {
		const data = await request.formData();
		const rawAction = formString(data, 'action');
		const threshold = optionalNumber(formString(data, 'threshold'));
		const input = {
			name: formString(data, 'name'),
			storage: formString(data, 'storage'),
			bucket: formString(data, 'bucket'),
			prefix: formString(data, 'prefix') || undefined,
			suffix: formString(data, 'suffix') || undefined,
			action: rawAction === 'read' || rawAction === 'detect' ? rawAction : ('moderate' as const),
			model: formString(data, 'model') || 'yoal/nsfw',
			writeSidecar: formBoolean(data, 'writeSidecar'),
			writeTags: formBoolean(data, 'writeTags'),
			quarantinePrefix: formString(data, 'quarantinePrefix') || null,
			approvePrefix: formString(data, 'approvePrefix') || null,
			...(threshold ? { threshold: threshold / 100 } : {})
		};
		const parsed = aiUploadRuleCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}
		return attempt(() => {
			const rule = core.ai.products.createUploadRule(locals.principal!, parsed.data);
			return `Created ${rule.name}. New objects in ${rule.bucket} are checked from now on.`;
		});
	},

	setRuleEnabled: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const enabled = formString(data, 'enabled') === '1';
		return attempt(() => {
			const rule = core.ai.products.updateUploadRule(locals.principal!, id, { enabled });
			return enabled ? `${rule.name} is on.` : `${rule.name} is paused.`;
		});
	},

	deleteRule: async ({ request, locals }) => {
		const data = await request.formData();
		const id = formString(data, 'id');
		const name = formString(data, 'name');
		return attempt(() => {
			core.ai.products.deleteUploadRule(locals.principal!, id);
			return `Deleted ${name || 'the rule'}. Objects it already moved or tagged stay as they are.`;
		});
	},

	cancelJob: async ({ request, locals }) => {
		const id = formString(await request.formData(), 'id');
		return attempt(() => {
			core.ai.products.cancelJob(locals.principal!, id);
			return 'Job cancelled. Items already done keep their results.';
		});
	}
};
