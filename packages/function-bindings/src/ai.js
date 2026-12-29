/**
 * Yoal AI Gateway `env.AI` service Worker (docs/AI.md §10, Phase N3).
 *
 * Usage inside a Function:
 *
 *   const res = await env.AI.run('chat-default', {
 *     messages: [{ role: 'user', content: 'Hello!' }]
 *   });
 *   const mod = await env.AI.run('yoal/nsfw', { image_url: 'https://...' });
 *   const emb = await env.AI.run('bge-small', { text: ['hello world'] });
 *   const models = await env.AI.models();
 *
 * Credentials arrive via workerd `fromEnvironment` (`YOAL_AI_URL`, `YOAL_AI_KEY`) so no API key
 * is ever written into the rendered capnp config.
 */

import { WorkerEntrypoint } from 'cloudflare:workers';

function normalizeBaseUrl(env) {
	const raw = (env.YOAL_AI_URL || env.AI_BASE_URL || '').replace(/\/+$/, '');
	if (!raw) throw new Error('env.AI is not configured: missing YOAL_AI_URL.');
	return raw;
}

function authHeaders(env, extra) {
	const headers = new Headers(extra || {});
	if (env.YOAL_AI_KEY) {
		headers.set('authorization', `Bearer ${env.YOAL_AI_KEY}`);
	}
	return headers;
}

function selectEndpoint(input, options) {
	if (options && typeof options.endpoint === 'string') return options.endpoint;
	if (!input || typeof input !== 'object') return '/chat/completions';
	if ('messages' in input) return '/chat/completions';
	if ('prompt' in input && !('messages' in input)) return '/completions';
	if ('text' in input || ('input' in input && options?.task === 'embed')) return '/embeddings';
	if ('documents' in input && 'query' in input) return '/rerank';
	if ('image_url' in input || 'image' in input || options?.task === 'moderate') return '/moderations';
	if ('pages' in input || 'pdf' in input || options?.task === 'read') return '/read';
	if ('voice' in input || options?.task === 'speak') return '/audio/speech';
	return '/chat/completions';
}

function buildPayload(model, endpoint, input) {
	if (endpoint === '/embeddings' && input && 'text' in input && !('input' in input)) {
		const { text, ...rest } = input;
		return { model, input: text, ...rest };
	}
	if (endpoint === '/moderations' && input && !('input' in input)) {
		if (typeof input.image_url === 'string') {
			return { model, input: [{ type: 'image_url', image_url: { url: input.image_url } }] };
		}
		if (typeof input.image === 'string') {
			return { model, input: [{ type: 'image_url', image_url: { url: input.image } }] };
		}
	}
	if (endpoint === '/read' && input && !('input' in input)) {
		if (typeof input.url === 'string') return { model, input: { url: input.url }, ...input };
		if (typeof input.object === 'string') return { model, input: { object: input.object }, ...input };
	}
	return { model, ...(input && typeof input === 'object' ? input : {}) };
}

export class Ai extends WorkerEntrypoint {
	async run(model, input = {}, options = {}) {
		if (!model || typeof model !== 'string') {
			throw new Error('env.AI.run(model, input) requires a model name.');
		}
		if (input !== null && typeof input !== 'object') {
			throw new TypeError(
				'env.AI.run(model, input) requires input to be an object, e.g. { messages: [...] } or { prompt }.',
			);
		}
		const baseUrl = normalizeBaseUrl(this.env);
		const endpoint = selectEndpoint(input, options);
		const body = buildPayload(model, endpoint, input);
		const headers = authHeaders(this.env, { 'content-type': 'application/json' });
		const response = await fetch(`${baseUrl}${endpoint}`, {
			method: 'POST',
			headers,
			body: JSON.stringify(body),
		});
		if (!response.ok) {
			const detail = await response.text().catch(() => '');
			throw new Error(`AI gateway error (${response.status}): ${detail.slice(0, 400)}`);
		}
		if (options?.raw === true || body.stream === true || endpoint === '/audio/speech') {
			return response;
		}
		const contentType = response.headers.get('content-type') || '';
		if (contentType.includes('application/json')) {
			const result = await response.json();
			// A slow answer begins with a 200 before its outcome is known (docs/AI.md D532).
			if (result && typeof result === 'object' && result.error?.message)
				throw new Error(`AI gateway error: ${String(result.error.message).slice(0, 400)}`);
			return result;
		}
		return await response.text();
	}

	async fetch(pathOrRequest, init) {
		const baseUrl = normalizeBaseUrl(this.env);
		if (pathOrRequest instanceof Request) {
			const url = new URL(pathOrRequest.url);
			const headers = authHeaders(this.env, pathOrRequest.headers);
			return await fetch(`${baseUrl}${url.pathname.replace(/^\/v1/, '')}${url.search}`, {
				method: pathOrRequest.method,
				headers,
				body: pathOrRequest.body,
			});
		}
		const path = String(pathOrRequest || '/models');
		const target = path.startsWith('http://') || path.startsWith('https://')
			? path
			: `${baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
		const headers = authHeaders(this.env, init?.headers);
		return await fetch(target, { ...(init || {}), headers });
	}

	async models() {
		const baseUrl = normalizeBaseUrl(this.env);
		const response = await fetch(`${baseUrl}/models`, {
			headers: authHeaders(this.env),
		});
		if (!response.ok) {
			throw new Error(`AI gateway /models failed (${response.status})`);
		}
		return await response.json();
	}
}

export default {
	async fetch() {
		return new Response('This binding is used through env.AI.run(model, input).', {
			status: 200,
			headers: { 'content-type': 'text/plain; charset=utf-8' },
		});
	},
};
