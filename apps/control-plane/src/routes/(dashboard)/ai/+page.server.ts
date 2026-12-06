import { fail } from '@sveltejs/kit';
import {
	aiAliasCreateSchema,
	aiKeyCreateSchema,
	aiPolicyCreateSchema,
	aiProviderCreateSchema,
	aiServerCreateSchema,
	aiUploadRuleCreateSchema,
	hasPermission,
	type AiAliasView,
	type AiCatalogueEntryView,
	type AiJobView,
	type AiKeyView,
	type AiModelView,
	type AiPolicyView,
	type AiProviderView,
	type AiServerView,
	type AiSharedModelView,
	type AiUploadRuleView,
	type AiUploadRunView,
	type AiUsageSummaryView
} from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { failStatus, formString, toFormFailure } from '../_lib/errors.js';
import { fieldErrorsFrom, optionalNumber } from '../databases/_lib/forms.server.js';
import type { Actions, PageServerLoad } from './$types';

type AiTab = 'servers' | 'models' | 'providers' | 'aliases' | 'policies' | 'jobs' | 'keys' | 'usage' | 'playground';
const VALID_TABS = new Set<AiTab>(['servers', 'models', 'providers', 'aliases', 'policies', 'jobs', 'keys', 'usage', 'playground']);

/** AI models, model servers, gateway keys, usage and playground (docs/AI.md N1–N2). */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const rawTab = url.searchParams.get('tab') as AiTab | null;
	const tab: AiTab = rawTab && VALID_TABS.has(rawTab) ? rawTab : 'servers';

	let catalogue: AiCatalogueEntryView[] = [];
	let models: AiModelView[] = [];
	let servers: AiServerView[] = [];
	let shared: AiSharedModelView[] = [];
	let providers: AiProviderView[] = [];
	let aliases: AiAliasView[] = [];
	let policies: AiPolicyView[] = [];
	let jobs: AiJobView[] = [];
	let uploadRules: AiUploadRuleView[] = [];
	let uploadRuns: AiUploadRunView[] = [];
	let keys: AiKeyView[] = [];
	let usage: AiUsageSummaryView | null = null;
	let denied = false;

	try {
		catalogue = core.ai.listCatalogue(principal);
		models = core.ai.listModels(principal);
		servers = core.ai.listServers(principal);
		shared = core.ai.gateway.listSharedModels(principal);
		providers = core.ai.providers.listProviders(principal);
		aliases = core.ai.providers.listAliases(principal);
		policies = core.ai.products.listPolicies(principal);
		jobs = core.ai.products.listJobs(principal);
		uploadRules = core.ai.products.listUploadRules(principal);
		uploadRuns = core.ai.products.listUploadRuns(principal);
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
		providers,
		aliases,
		policies,
		jobs,
		uploadRules,
		uploadRuns,
		keys,
		usage,
		projects,
		canManageCatalogue: core.ctx.platformIam.allows(principal, 'platform:ai'),
		canCreateServer: hasPermission(principal, 'aiServer:create'),
		canUpdateServer: hasPermission(principal, 'aiServer:update'),
		canDeleteServer: hasPermission(principal, 'aiServer:delete'),
		canExposeServer: hasPermission(principal, 'aiServer:expose'),
		canManageKeys: hasPermission(principal, 'accessKey:create'),
		canManageProviders: hasPermission(principal, 'aiModel:create'),
		canManageAliases: hasPermission(principal, 'aiPolicy:update')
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

	exposeServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const pub = formString(data, 'public') === '1';
		try {
			const updated = core.ai.setServerPublicDirect(principal, name, { public: pub });
			return {
				ok: true,
				message: pub
					? `Public direct access enabled at https://${updated.direct.host}`
					: `Public direct access disabled for "${name}".`
			};
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createSharedServer: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const model = formString(data, 'model');
		const memoryMb = optionalNumber(formString(data, 'memoryMb'));
		const cpus = optionalNumber(formString(data, 'cpus'));
		try {
			core.ai.createSharedServer(principal, { name, model, memoryMb, cpus });
			return { ok: true, message: `Deployed shared model "yoal/${name}".` };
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
	},

	createProvider: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const kind = formString(data, 'kind') === 'anthropic' ? ('anthropic' as const) : ('openai-compatible' as const);
		const baseUrl = formString(data, 'baseUrl') || undefined;
		const apiKey = formString(data, 'apiKey');
		const modelsRaw = formString(data, 'models');
		const models = modelsRaw ? modelsRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
		const input = { name, kind, baseUrl, apiKey, models };
		const parsed = aiProviderCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, { message: 'Check the highlighted provider fields.', fieldErrors: fieldErrorsFrom(parsed.error.issues) });
		}
		try {
			core.ai.providers.createProvider(principal, input);
			return { ok: true, message: `Added provider connection "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	deleteProvider: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		try {
			core.ai.providers.deleteProvider(principal, id);
			return { ok: true, message: 'Removed provider connection.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createAlias: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const targetsRaw = formString(data, 'targets');
		const targets = targetsRaw
			.split(/[\n,]/)
			.map((s) => s.trim())
			.filter(Boolean)
			.map((route) => ({ route, weight: 1 }));
		const timeoutMs = optionalNumber(formString(data, 'timeoutMs'));
		const input = { name, targets, timeoutMs: timeoutMs ?? null };
		const parsed = aiAliasCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, { message: 'Check the alias name and targets.', fieldErrors: fieldErrorsFrom(parsed.error.issues) });
		}
		try {
			core.ai.providers.createAlias(principal, input);
			return { ok: true, message: `Created alias "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	deleteAlias: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		try {
			core.ai.providers.deleteAlias(principal, id);
			return { ok: true, message: 'Deleted alias.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createPolicy: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const rawScope = formString(data, 'scope');
		const scope = rawScope === 'key' || rawScope === 'project' ? rawScope : ('org' as const);
		const targetId = formString(data, 'targetId') || null;
		const rawInputMod = formString(data, 'moderationInput');
		const modInput = rawInputMod === 'block' || rawInputMod === 'flag' ? rawInputMod : ('off' as const);
		const modModel = formString(data, 'moderationModel') || 'yoal/nsfw';
		const rawLog = formString(data, 'logging');
		const logging = rawLog === 'metadata' || rawLog === 'full' ? rawLog : ('off' as const);
		const input = {
			name,
			scope,
			targetId,
			moderation: { input: modInput, model: modModel },
			logging
		};
		const parsed = aiPolicyCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, { message: 'Check the policy fields.', fieldErrors: fieldErrorsFrom(parsed.error.issues) });
		}
		try {
			core.ai.products.createPolicy(principal, parsed.data);
			return { ok: true, message: `Created AI policy "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	deletePolicy: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		try {
			core.ai.products.deletePolicy(principal, id);
			return { ok: true, message: 'Deleted policy.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	createUploadRule: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const name = formString(data, 'name');
		const storage = formString(data, 'storage');
		const bucket = formString(data, 'bucket');
		const prefix = formString(data, 'prefix') || undefined;
		const rawAction = formString(data, 'action');
		const action = rawAction === 'read' || rawAction === 'detect' ? rawAction : ('moderate' as const);
		const model = formString(data, 'model') || 'yoal/nsfw';
		const quarantinePrefix = formString(data, 'quarantinePrefix') || null;
		const approvePrefix = formString(data, 'approvePrefix') || null;
		const input = { name, storage, bucket, prefix, action, model, quarantinePrefix, approvePrefix };
		const parsed = aiUploadRuleCreateSchema.safeParse(input);
		if (!parsed.success) {
			return fail(400, { message: 'Check the upload rule fields.', fieldErrors: fieldErrorsFrom(parsed.error.issues) });
		}
		try {
			core.ai.products.createUploadRule(principal, parsed.data);
			return { ok: true, message: `Created upload rule "${name}".` };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	},

	deleteUploadRule: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const id = formString(data, 'id');
		try {
			core.ai.products.deleteUploadRule(principal, id);
			return { ok: true, message: 'Deleted upload rule.' };
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
	}
};
