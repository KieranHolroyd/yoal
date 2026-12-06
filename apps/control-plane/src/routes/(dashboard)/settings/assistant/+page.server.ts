import { fail } from '@sveltejs/kit';
import { PLATFORM_CONFIG_SECTIONS, type PlatformConfigKey } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import {
	agentDetail,
	resetAgentDetail,
	saveAgentDetail,
	validateAgentDetail
} from '#lib/server/assistant/settings.js';
import { assistantTools } from '#lib/server/assistant/tools.js';
import {
	assistantConfig,
	isLocalAssistantEndpoint,
	LOCAL_LLM_PRESETS,
	testProvider
} from '#lib/server/assistant/config.js';
import { currentSection } from '#lib/server/platform-config.js';
import { formBoolean, formRawString, formString } from '../../_lib/errors.js';
import { policyState, savePolicies } from '../_lib/policies.server.js';
import {
	collect,
	configState,
	fieldFailure,
	queueConfig,
	requireOwnerPage
} from '../_platform.server.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Settings → Assistant is owner-only, like the other platform settings. The API key is write-only:
 * it is never sent back to the browser, and a blank field keeps the saved one. Saving validates by
 * listing the provider's models first, so a typo fails here instead of at the first chat turn.
 */

export const load: PageServerLoad = ({ locals }) => {
	const principal = requireOwnerPage(locals);
	const contentDomain = process.env.YOAL_CONTENT_DOMAIN?.trim();
	const currentCfg = assistantConfig();

	// List locally hosted Yoal chat servers & aliases so the owner can connect the assistant in one click.
	let yoalChatTargets: Array<{
		id: string;
		label: string;
		kind: 'server' | 'shared' | 'alias';
		status: string;
		directUrl: string | null;
	}> = [];
	try {
		const servers = core.ai.listServers(principal).filter((s) => s.tasks.includes('chat'));
		const shared = core.ai.gateway
			.listSharedModels(principal)
			.filter((s) => s.enabledForOrg && s.tasks.includes('chat'));
		const aliases = core.ai.providers.listAliases(principal);

		yoalChatTargets = [
			...servers.map((s) => ({
				id: s.name,
				label: `${s.name} (${s.modelName} · ${s.engine} · ${s.status})`,
				kind: 'server' as const,
				status: s.status,
				directUrl: s.hostPort ? `http://127.0.0.1:${s.hostPort}/v1` : null
			})),
			...shared.map((s) => ({
				id: s.routeName,
				label: `${s.routeName} (shared · ${s.modelName} · ${s.status})`,
				kind: 'shared' as const,
				status: s.status,
				directUrl: null
			})),
			...aliases.map((a) => ({
				id: a.name,
				label: `${a.name} (alias → ${a.targets.map((t) => t.route).join(' → ')})`,
				kind: 'alias' as const,
				status: 'alias',
				directUrl: null
			}))
		];
	} catch {}

	return {
		...configState(),
		...policyState(),
		assistant: currentSection('assistant'),
		isLocal: currentCfg ? isLocalAssistantEndpoint(currentCfg) : false,
		yoalAiBaseUrl: contentDomain ? `https://ai.${contentDomain}/v1` : '',
		yoalChatTargets,
		localPresets: LOCAL_LLM_PRESETS,
		agent: agentDetail(),
		catalog: assistantTools(principal)
			.map(({ name, title, description, destructive }) => ({
				name,
				title,
				description,
				destructive
			}))
			.sort((a, b) => a.title.localeCompare(b.title))
	};
};

function fields(data: FormData) {
	return collect([
		{
			field: 'provider',
			key: 'YOAL_ASSISTANT_PROVIDER',
			value: formString(data, 'provider') || 'openai-compatible',
			required: true,
			label: 'Provider'
		},
		{
			field: 'baseUrl',
			key: 'YOAL_ASSISTANT_BASE_URL',
			value: formString(data, 'baseUrl'),
			required: true,
			label: 'Base URL'
		},
		{
			field: 'model',
			key: 'YOAL_ASSISTANT_MODEL',
			value: formString(data, 'model'),
			required: true,
			label: 'Model'
		},
		{
			field: 'apiKey',
			key: 'YOAL_ASSISTANT_API_KEY',
			value: formRawString(data, 'apiKey'),
			secret: true,
			label: 'API key'
		}
	]);
}

export const actions: Actions = {
	savePolicies,

	saveAgent: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const tools = formBoolean(data, 'allTools')
			? null
			: data.getAll('tools').filter((value): value is string => typeof value === 'string');
		const allowedTools = new Set(assistantTools(principal).map((tool) => tool.name));
		const result = validateAgentDetail(
			{
				system: formString(data, 'instructions'),
				model: formString(data, 'model'),
				tools
			},
			allowedTools
		);
		if (!result.ok) return fail(400, { message: result.error });
		saveAgentDetail(principal, result.value);
		return { success: 'Assistant saved. The next turn uses the new details.' };
	},

	resetAgent: async ({ locals }) => {
		const principal = requireOwnerPage(locals);
		resetAgentDetail(principal);
		return { success: 'Assistant reset to its built-in details.' };
	},

	save: async ({ request, locals }) => {
		const principal = requireOwnerPage(locals);
		const data = await request.formData();
		const { set, unset, fieldErrors } = fields(data);
		if (Object.keys(fieldErrors).length) return fieldFailure(fieldErrors);

		const provider = set.YOAL_ASSISTANT_PROVIDER ?? 'openai-compatible';
		const baseUrl = set.YOAL_ASSISTANT_BASE_URL!;
		const model = set.YOAL_ASSISTANT_MODEL!;
		let apiKey = set.YOAL_ASSISTANT_API_KEY || process.env.YOAL_ASSISTANT_API_KEY;
		let autoMintedKey = false;

		// One-click Yoal AI Gateway setup: auto-mint a scoped `yoal_ai_` key when connecting to
		// `ai.<contentDomain>/v1` without manually pasting a key.
		const contentDomain = process.env.YOAL_CONTENT_DOMAIN?.trim();
		const gatewayUrl = contentDomain ? `https://ai.${contentDomain}/v1` : '';
		if (provider === 'yoal' && !apiKey && gatewayUrl && baseUrl.replace(/\/$/, '') === gatewayUrl) {
			try {
				const minted = core.ai.gateway.createKey(principal, {
					name: `yoal-assistant-${model}`.slice(0, 80),
					models: [model]
				});
				apiKey = minted.key;
				set.YOAL_ASSISTANT_API_KEY = minted.key;
				autoMintedKey = true;
			} catch {}
		}

		// Recognise locally managed Yoal AI servers/aliases even when currently scaled-to-zero (`stopped`).
		let knownYoalLocalTarget = false;
		if (provider === 'yoal') {
			try {
				const matchesServer = core.ai
					.listServers(principal)
					.some((s) => s.name === model || `${principal.orgId}/${s.name}` === model || s.modelName === model);
				const matchesShared = core.ai.gateway
					.listSharedModels(principal)
					.some((s) => s.routeName === model);
				const matchesAlias = core.ai.providers
					.listAliases(principal)
					.some((a) => a.name === model || a.routeName === model);
				knownYoalLocalTarget = matchesServer || matchesShared || matchesAlias;
			} catch {}
		}

		const result = await testProvider(
			{ baseUrl, apiKey, model },
			AbortSignal.timeout(15_000)
		);
		if (!result.ok && !knownYoalLocalTarget)
			return fail(400, {
				message: `Not saved — the provider check failed. ${result.message}`,
				fieldErrors: { baseUrl: 'The provider did not answer with a model list.' }
			});

		const known = result.ok && result.models.length > 0 && result.models.includes(model);
		const summaryMsg = !result.ok && knownYoalLocalTarget
			? `Saved Yoal local LLM "${model}" (server will wake automatically on the first chat turn).`
			: known || (result.ok && result.models.length === 0)
				? `Provider answered (${result.ok ? result.models.length : 0} models). Saving ${model}.`
				: `Provider answered, but “${model}” is not in its model list. Saving anyway — check the name if a turn fails.`;

		return queueConfig(
			locals,
			{ action: 'configure', section: 'assistant', set, unset },
			[
				summaryMsg,
				autoMintedKey ? 'A scoped yoal_ai_ key was minted automatically.' : '',
				'The dashboard restarts for a few seconds.'
			]
				.filter(Boolean)
				.join(' ')
		);
	},

	remove: async ({ locals }) =>
		queueConfig(
			locals,
			{
				action: 'configure',
				section: 'assistant',
				set: {},
				unset: [...PLATFORM_CONFIG_SECTIONS.assistant] as PlatformConfigKey[]
			},
			'Removing the assistant configuration. The launcher disappears when the dashboard restarts.'
		),

	test: async ({ locals }) => {
		requireOwnerPage(locals);
		const baseUrl = process.env.YOAL_ASSISTANT_BASE_URL;
		if (!baseUrl) return fail(409, { message: 'The assistant is not configured yet.' });
		const result = await testProvider(
			{
				baseUrl,
				apiKey: process.env.YOAL_ASSISTANT_API_KEY,
				model: process.env.YOAL_ASSISTANT_MODEL
			},
			AbortSignal.timeout(15_000)
		);
		if (!result.ok) return fail(502, { message: `The provider check failed. ${result.message}` });
		return {
			success: `Provider answered with ${result.models.length} model${result.models.length === 1 ? '' : 's'}${
				result.models.length > 0 ? `: ${result.models.slice(0, 8).join(', ')}` : ''
			}.`
		};
	}
};
