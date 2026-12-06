import type { AssistantStatus } from '@yoal/contracts';

/**
 * Settings → Assistant (docs/ASSISTANT.md). The assistant is optional and off until an owner
 * configures an OpenAI-compatible or local LLM provider. Values come from the process environment,
 * which in production is `/etc/yoal/yoal.env` (written by `yoal-platform-config`) and in
 * development is `.data/platform-settings.json`.
 */

export type AssistantProviderKind =
	| 'yoal'
	| 'local'
	| 'ollama'
	| 'openai'
	| 'openai-compatible'
	| 'openrouter';

export interface AssistantRuntimeConfig {
	provider: AssistantProviderKind;
	baseUrl: string;
	model: string;
	apiKey?: string;
}

export const LOCAL_LLM_PRESETS = [
	{ id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', provider: 'ollama' as const },
	{ id: 'llamacpp', label: 'llama.cpp server', baseUrl: 'http://127.0.0.1:8080/v1', provider: 'local' as const },
	{ id: 'lmstudio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', provider: 'local' as const },
	{ id: 'vllm', label: 'vLLM', baseUrl: 'http://127.0.0.1:8000/v1', provider: 'local' as const }
] as const;

function yoalGatewayDefaultBaseUrl(): string {
	const domain = process.env.YOAL_CONTENT_DOMAIN?.trim();
	return domain ? `https://ai.${domain}/v1` : 'http://127.0.0.1:8080/v1';
}

const DEFAULT_BASE_URL: Record<AssistantProviderKind, string> = {
	yoal: '',
	local: 'http://127.0.0.1:8080/v1',
	ollama: 'http://127.0.0.1:11434/v1',
	openai: 'https://api.openai.com/v1',
	'openai-compatible': 'https://api.openai.com/v1',
	openrouter: 'https://openrouter.ai/api/v1'
};

function providerFromEnv(): AssistantProviderKind {
	const value = process.env.YOAL_ASSISTANT_PROVIDER;
	if (
		value === 'yoal' ||
		value === 'local' ||
		value === 'ollama' ||
		value === 'openai' ||
		value === 'openrouter'
	) {
		return value;
	}
	return 'openai-compatible';
}

/** True when a hostname is loopback, RFC1918 LAN, WireGuard/CGNAT overlay (`100.64.0.0/10`), or `.local`. */
export function isPrivateOrLocalHostname(hostname: string): boolean {
	const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
	if (!host) return false;
	if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) {
		return true;
	}
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
	if (ipv4) {
		const a = Number(ipv4[1]);
		const b = Number(ipv4[2]);
		if (a === 127 || a === 10) return true;
		if (a === 192 && b === 168) return true;
		if (a === 172 && b >= 16 && b <= 31) return true;
		if (a === 100 && b >= 64 && b <= 127) return true;
		if (a === 169 && b === 254) return true;
	}
	if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;
	return false;
}

/** True when assistant traffic stays on this host, LAN/overlay, or Yoal's own AI gateway. */
export function isLocalAssistantEndpoint(
	config: Pick<AssistantRuntimeConfig, 'provider' | 'baseUrl'>
): boolean {
	if (config.provider === 'yoal' || config.provider === 'local' || config.provider === 'ollama') {
		return true;
	}
	try {
		const parsed = new URL(config.baseUrl);
		return isPrivateOrLocalHostname(parsed.hostname);
	} catch {
		return false;
	}
}

/** Allowed targets for owner-initiated local LLM model discovery (loopback, LAN, overlay). */
export function isAllowedLocalProbeUrl(rawUrl: string): boolean {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
		if (parsed.username || parsed.password) return false;
		return isPrivateOrLocalHostname(parsed.hostname);
	} catch {
		return false;
	}
}

/** `null` means the feature is not configured (or explicitly disabled). */
export function assistantConfig(): AssistantRuntimeConfig | null {
	if (process.env.YOAL_ASSISTANT_DISABLED === '1') return null;
	const provider = providerFromEnv();
	const defaultBase = provider === 'yoal' ? yoalGatewayDefaultBaseUrl() : DEFAULT_BASE_URL[provider];
	const baseUrl = (process.env.YOAL_ASSISTANT_BASE_URL || defaultBase).replace(/\/$/, '');
	const model = process.env.YOAL_ASSISTANT_MODEL;
	if (!baseUrl || !model) return null;
	return {
		provider,
		baseUrl,
		model,
		apiKey: process.env.YOAL_ASSISTANT_API_KEY || undefined
	};
}

export const assistantEnabled = (): boolean => assistantConfig() !== null;

/** Public status for the dashboard: never includes the API key. */
export function assistantStatus(): AssistantStatus {
	const config = assistantConfig();
	return {
		enabled: config !== null,
		configured: config !== null,
		provider: config?.provider ?? null,
		model: config?.model ?? null,
		local: config !== null ? isLocalAssistantEndpoint(config) : false
	};
}

/** Credentials for an OpenAI-compatible endpoint. Local endpoints (Ollama/llama.cpp/LM Studio) ignore empty tokens. */
export function providerHeaders(config: AssistantRuntimeConfig): Record<string, string> {
	const headers: Record<string, string> = { 'content-type': 'application/json' };
	if (config.apiKey) headers.authorization = `Bearer ${config.apiKey}`;
	if (config.provider === 'openrouter') {
		// OpenRouter's optional attribution headers; harmless for other gateways.
		headers['x-title'] = 'Yoal';
		const origin = process.env.YOAL_PLATFORM_ORIGIN;
		if (origin) headers['http-referer'] = origin;
	}
	return headers;
}

/**
 * Probe an OpenAI-compatible `/models` endpoint (with Ollama `/api/tags` fallback) to list models
 * available on a local host or LAN server.
 */
export async function probeLocalModels(
	config: Pick<AssistantRuntimeConfig, 'baseUrl' | 'apiKey'>,
	signal?: AbortSignal,
	fetchFn: typeof fetch = fetch
): Promise<{ ok: true; models: string[] } | { ok: false; message: string }> {
	const baseUrl = config.baseUrl.replace(/\/$/, '');
	const headers = providerHeaders({
		...config,
		provider: 'local',
		model: ''
	});
	try {
		const res = await fetchFn(`${baseUrl}/models`, { headers, signal });
		if (res.ok) {
			const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
			const models = (body.data ?? [])
				.map((m) => (typeof m.id === 'string' ? m.id : ''))
				.filter(Boolean)
				.sort();
			if (models.length > 0) return { ok: true, models };
		}

		// Ollama fallback: `/v1` → `/api/tags` when `/v1/models` is empty or older Ollama build.
		const ollamaRoot = baseUrl.replace(/\/v1$/, '');
		const tagsRes = await fetchFn(`${ollamaRoot}/api/tags`, { headers, signal }).catch(() => null);
		if (tagsRes?.ok) {
			const body = (await tagsRes.json()) as { models?: Array<{ name?: unknown; model?: unknown }> };
			const models = (body.models ?? [])
				.map((m) => (typeof m.name === 'string' ? m.name : typeof m.model === 'string' ? m.model : ''))
				.filter(Boolean)
				.sort();
			return { ok: true, models };
		}

		if (res.ok) return { ok: true, models: [] };
		const detail = (await res.text().catch(() => '')).slice(0, 400);
		return {
			ok: false,
			message: `Local LLM endpoint answered ${res.status}: ${detail || res.statusText}`
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, message: `Could not reach local LLM at ${baseUrl}: ${message}` };
	}
}

/**
 * Validate a provider by listing its models. This is the Settings → Assistant "Test" button and
 * the pre-save check, so a typo in the base URL or key fails before the control plane restarts.
 */
export async function testProvider(
	config: Pick<AssistantRuntimeConfig, 'baseUrl' | 'apiKey'> & { model?: string },
	signal?: AbortSignal,
	fetchFn: typeof fetch = fetch
): Promise<{ ok: true; models: string[] } | { ok: false; message: string }> {
	const baseUrl = config.baseUrl.replace(/\/$/, '');
	try {
		const response = await fetchFn(`${baseUrl}/models`, {
			headers: providerHeaders({
				...config,
				provider: 'openai-compatible',
				model: config.model ?? ''
			}),
			signal
		});
		if (response.ok) {
			const body = (await response.json()) as { data?: Array<{ id?: unknown }> };
			const models = (body.data ?? [])
				.map((model) => (typeof model.id === 'string' ? model.id : ''))
				.filter(Boolean)
				.sort();
			return { ok: true, models };
		}
		// Ollama native fallback when `/v1/models` isn't available
		const ollamaRoot = baseUrl.replace(/\/v1$/, '');
		if (response.status === 404 && isAllowedLocalProbeUrl(baseUrl)) {
			const tagsRes = await fetchFn(`${ollamaRoot}/api/tags`, { signal }).catch(() => null);
			if (tagsRes?.ok) {
				const body = (await tagsRes.json()) as { models?: Array<{ name?: unknown }> };
				const models = (body.models ?? [])
					.map((m) => (typeof m.name === 'string' ? m.name : ''))
					.filter(Boolean)
					.sort();
				return { ok: true, models };
			}
		}
		// Not every compatible server implements /models. A one-token completion is a real test.
		if ((response.status === 404 || response.status === 405) && config.model) {
			const probe = await fetchFn(`${baseUrl}/chat/completions`, {
				method: 'POST',
				headers: providerHeaders({
					...config,
					provider: 'openai-compatible',
					model: config.model
				}),
				body: JSON.stringify({
					model: config.model,
					messages: [{ role: 'user', content: 'ping' }],
					max_tokens: 1,
					stream: false
				}),
				signal
			});
			if (probe.ok) return { ok: true, models: [] };
			const detail = (await probe.text()).slice(0, 400);
			return {
				ok: false,
				message: `The provider has no /models endpoint and a test completion failed (${probe.status}): ${detail || probe.statusText}`
			};
		}
		const body = (await response.text()).slice(0, 400);
		return {
			ok: false,
			message: `The provider answered ${response.status}: ${body || response.statusText}`
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return { ok: false, message: `Could not reach the provider: ${message}` };
	}
}
