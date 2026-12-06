import { fail } from '@sveltejs/kit';
import {
	aiKeyCreateSchema,
	aiServerCreateSchema,
	hasPermission,
	type AiCatalogueEntryView,
	type AiKeyView,
	type AiModelView,
	type AiServerView,
	type AiSharedModelView,
	type AiUsageSummaryView
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { failStatus, formString, toFormFailure } from '../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../databases/_lib/forms.server.js';
import type { Actions, PageServerLoad } from './$types';

type AiTab = 'servers' | 'models' | 'keys' | 'usage' | 'playground';
const VALID_TABS = new Set<AiTab>(['servers', 'models', 'keys', 'usage', 'playground']);

/** AI models, model servers, gateway keys, usage and playground (docs/AI.md N1–N2). */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const rawTab = url.searchParams.get('tab') as AiTab | null;
	const tab: AiTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : 'servers';

	let catalogue: AiCatalogueEntryView[] = [];
	let models: AiModelView[] = [];
	let servers: AiServerView[] = [];
	let shared: AiSharedModelView[] = [];
	let keys: AiKeyView[] = [];
	let usage: AiUsageSummaryView | null = null;
	let denied = false;

	try {
		catalogue = core.ai.listCatalogue(principal);
		models = core.ai.listModels(principal);
		servers = core.ai.listServers(principal);
		shared = core.ai.gateway.listSharedModels(principal);
		keys = core.ai.gateway.listKeys(principal);
		usage = core.ai.gateway.queryUsage(principal);
	} catch {
		denied = true;
	}

	let projects: Array<{ slug: string; name: string }> = [];
	if (hasPermission(principal, 'project:update')) {
		try {
			projects = core.projects.list(principal).map((p) => ({ slug: p.slug, name: p.name }));
		} catch {}
	}

	return {
		tab,
		denied,
		enabled: features.AI,
		gatewayBaseUrl: core.ai.gateway.gatewayBaseUrl(),
		catalogue,
		models,
		servers,
		shared,
		keys,
		usage,
		projects,
		canManageCatalogue: core.ctx.platformIam.allows(principal, 'platform:ai'),
		canCreateServer: hasPermission(principal, 'aiServer:create'),
		canUpdateServer: hasPermission(principal, 'aiServer:update'),
		canDeleteServer: hasPermission(principal, 'aiServer:delete'),
		canManageKeys: hasPermission(principal, 'accessKey:create')
	};
};

export const actions: Actions = {
	enableModel: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		const conditions = data.getAll('condition').map((v) => String(v));
		try {
			core.ai.enableCatalogueEntry(principal, id, { acceptedConditions: conditions });
			return { ok: true, message: `Enabled model "${id}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const model = formString(data, 'model');
		const project = formString(data, 'project');
		const envPrefix = formString(data, 'envPrefix').toUpperCase();
		const memoryMb = optionalNumber(formString(data, 'memoryMb'));
		const cpus = optionalNumber(formString(data, 'cpus'));
		const idleMode = formString(data, 'idleMode') === 'always' ? ('always' as const) : ('stop' as const);

		const input = {
			name,
			model,
			memoryMb,
			cpus,
			idle: { mode: idleMode },
			project: project || undefined,
			envPrefix: project && envPrefix ? envPrefix : undefined
		};

		const parsed = aiServerCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, {
				message: 'Check the highlighted fields.',
				fieldErrors: fieldErrorsFrom(parsed.error.issues)
			});
		}

		try {
			core.ai.createServer(principal, input);
			return { ok: true, message: `Created AI server "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	restartServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		try {
			core.ai.restartServer(principal, name);
			return { ok: true, message: `Restarting "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	deleteServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		try {
			core.ai.deleteServer(principal, name);
			return { ok: true, message: `Deleted "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createKey: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const modelsRaw = formString(data, 'models');
		const models = modelsRaw
			? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean)
			: ['*'];
		const rpm = optionalNumber(formString(data, 'rpm'));
		const tpm = optionalNumber(formString(data, 'tpm'));
		const dailyTokenBudget = optionalNumber(formString(data, 'dailyTokenBudget'));

		const input = {
			name,
			models,
			limits: {
				...(rpm ? { rpm } : {}),
				...(tpm ? { tpm } : {}),
				...(dailyTokenBudget ? { dailyTokenBudget } : {})
			}
		};
		const parsed = aiKeyCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, { message: 'Invalid AI key fields.', fieldErrors: fieldErrorsFrom(parsed.error.issues) });
		}
		try {
			const minted = core.ai.gateway.createKey(principal, input);
			return {
				ok: true,
				message: `Created AI key "${name}". Copy it now — it will not be shown again.`,
				mintedKey: minted.key
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	revokeKey: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		try {
			core.ai.gateway.revokeKey(principal, id);
			return { ok: true, message: 'Revoked AI key.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	toggleShared: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const serverId = formString(data, 'serverId');
		const enabled = formString(data, 'enabled') === '1';
		try {
			core.ai.gateway.setSharedOrgEnabled(principal, { serverId, enabled });
			return { ok: true, message: enabled ? 'Enabled shared model for this org.' : 'Disabled shared model for this org.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	}
};
