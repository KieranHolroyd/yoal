import type { AssistantModelInfo } from '@yoal/contracts';
import { json } from '#lib/server/api.js';
import { isAllowedLocalProbeUrl, probeLocalModels } from '#lib/server/assistant/config.js';
import { listOpenRouterModels } from '#lib/server/assistant/openrouter.js';
import { core } from '#lib/server/core.js';
import { canConfigurePlatform } from '#lib/server/platform-config.js';
import type { RequestHandler } from './$types';

/**
 * Owner-only model picker for Settings → Assistant:
 *  - `provider=openrouter`: fetches OpenRouter's public tool-capable catalogue
 *  - `provider=yoal`: lists chat-capable Yoal-hosted AI servers, shared chat models and aliases
 *  - `provider=local` | `provider=ollama`: probes a loopback/LAN/overlay endpoint's `/models` (or Ollama `/api/tags`)
 */
export const GET: RequestHandler = async ({ locals, url }) => {
	if (!canConfigurePlatform(locals.principal))
		return json(
			{ error: 'forbidden', message: 'Only the owner can browse assistant models.' },
			403
		);

	const provider = url.searchParams.get('provider') ?? 'openrouter';

	if (provider === 'openrouter') {
		const result = await listOpenRouterModels({
			force: url.searchParams.get('refresh') === '1',
			signal: AbortSignal.timeout(15_000)
		});
		if (!result.ok) return json({ error: 'provider_error', message: result.message }, 502);
		return json({ provider: 'openrouter', models: result.models }, 200, {
			'cache-control': 'private, max-age=300'
		});
	}

	if (provider === 'yoal') {
		const principal = locals.principal!;
		const models: AssistantModelInfo[] = [];
		try {
			for (const srv of core.ai.listServers(principal)) {
				if (!srv.tasks.includes('chat')) continue;
				models.push({
					id: srv.name,
					name: `${srv.name} (${srv.modelName} · ${srv.engine} · ${srv.status})`,
					contextLength: srv.limits.maxModelLen ?? null,
					promptPrice: 0,
					completionPrice: 0,
					supportsTools: true
				});
			}
			for (const shared of core.ai.gateway.listSharedModels(principal)) {
				if (!shared.enabledForOrg || !shared.tasks.includes('chat')) continue;
				models.push({
					id: shared.routeName,
					name: `${shared.routeName} (shared · ${shared.modelName})`,
					contextLength: null,
					promptPrice: 0,
					completionPrice: 0,
					supportsTools: true
				});
			}
			for (const alias of core.ai.providers.listAliases(principal)) {
				models.push({
					id: alias.name,
					name: `${alias.name} (alias → ${alias.targets.map((t) => t.route).join(' → ')})`,
					contextLength: null,
					promptPrice: null,
					completionPrice: null,
					supportsTools: true
				});
			}
		} catch {}
		return json({ provider: 'yoal', models }, 200, { 'cache-control': 'no-store' });
	}

	if (provider === 'local' || provider === 'ollama') {
		const rawBaseUrl = (
			url.searchParams.get('baseUrl') ||
			(provider === 'ollama' ? 'http://127.0.0.1:11434/v1' : 'http://127.0.0.1:8080/v1')
		).trim();
		if (!isAllowedLocalProbeUrl(rawBaseUrl)) {
			return json(
				{
					error: 'invalid_base_url',
					message: 'Local model discovery only probes loopback, LAN (RFC1918), overlay (100.64/10) or .local endpoints.'
				},
				400
			);
		}
		const probe = await probeLocalModels(
			{ baseUrl: rawBaseUrl },
			AbortSignal.timeout(8_000)
		);
		if (!probe.ok) return json({ error: 'provider_error', message: probe.message }, 502);
		const models: AssistantModelInfo[] = probe.models.map((id) => ({
			id,
			name: id,
			contextLength: null,
			promptPrice: 0,
			completionPrice: 0,
			supportsTools: true
		}));
		return json({ provider, models }, 200, { 'cache-control': 'no-store' });
	}

	return json(
		{
			error: 'unsupported_provider',
			message: 'Model browsing is available for openrouter, yoal, local and ollama.'
		},
		400
	);
};
