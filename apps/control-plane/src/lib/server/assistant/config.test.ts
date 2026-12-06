import { describe, expect, test } from 'bun:test';
import {
	isAllowedLocalProbeUrl,
	isLocalAssistantEndpoint,
	isPrivateOrLocalHostname,
	probeLocalModels,
	testProvider
} from './config.ts';

describe('Local LLM assistant support', () => {
	test('classifies loopback, RFC1918 LAN, WireGuard overlay and Yoal endpoints as local', () => {
		expect(isPrivateOrLocalHostname('127.0.0.1')).toBe(true);
		expect(isPrivateOrLocalHostname('localhost')).toBe(true);
		expect(isPrivateOrLocalHostname('192.168.1.42')).toBe(true);
		expect(isPrivateOrLocalHostname('10.0.0.5')).toBe(true);
		expect(isPrivateOrLocalHostname('100.64.0.12')).toBe(true);
		expect(isPrivateOrLocalHostname('mac-studio.local')).toBe(true);
		expect(isPrivateOrLocalHostname('api.openai.com')).toBe(false);
		expect(isPrivateOrLocalHostname('openrouter.ai')).toBe(false);

		expect(isLocalAssistantEndpoint({ provider: 'yoal', baseUrl: 'https://ai.example.com/v1' })).toBe(true);
		expect(isLocalAssistantEndpoint({ provider: 'local', baseUrl: 'http://127.0.0.1:8080/v1' })).toBe(true);
		expect(isLocalAssistantEndpoint({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1' })).toBe(true);
		expect(isLocalAssistantEndpoint({ provider: 'openai-compatible', baseUrl: 'http://192.168.1.10:8000/v1' })).toBe(true);
		expect(isLocalAssistantEndpoint({ provider: 'openai', baseUrl: 'https://api.openai.com/v1' })).toBe(false);

		// Local model discovery SSRF guard: allows local/LAN/overlay, blocks public internet & credentials
		expect(isAllowedLocalProbeUrl('http://127.0.0.1:11434/v1')).toBe(true);
		expect(isAllowedLocalProbeUrl('http://192.168.1.20:8080/v1')).toBe(true);
		expect(isAllowedLocalProbeUrl('https://api.openai.com/v1')).toBe(false);
		expect(isAllowedLocalProbeUrl('http://user:pass@127.0.0.1:8080/v1')).toBe(false);
	});

	test('probes OpenAI-compatible /models and falls back to Ollama /api/tags', async () => {
		const llamaFetch = (async (input: string | URL) => {
			if (String(input) === 'http://127.0.0.1:8080/v1/models') {
				return Response.json({ data: [{ id: 'Qwen3-4B-Q4_K_M.gguf' }] });
			}
			return new Response('not found', { status: 404 });
		}) as unknown as typeof fetch;

		const llamaRes = await probeLocalModels({ baseUrl: 'http://127.0.0.1:8080/v1' }, undefined, llamaFetch);
		expect(llamaRes).toEqual({ ok: true, models: ['Qwen3-4B-Q4_K_M.gguf'] });

		const ollamaFetch = (async (input: string | URL) => {
			if (String(input) === 'http://127.0.0.1:11434/v1/models') {
				return new Response('not found', { status: 404 });
			}
			if (String(input) === 'http://127.0.0.1:11434/api/tags') {
				return Response.json({ models: [{ name: 'qwen3:8b' }, { name: 'llama3.2:latest' }] });
			}
			return new Response('unexpected', { status: 500 });
		}) as unknown as typeof fetch;

		const ollamaRes = await probeLocalModels({ baseUrl: 'http://127.0.0.1:11434/v1' }, undefined, ollamaFetch);
		expect(ollamaRes).toEqual({ ok: true, models: ['llama3.2:latest', 'qwen3:8b'] });

		const tested = await testProvider({ baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' }, undefined, ollamaFetch);
		expect(tested).toEqual({ ok: true, models: ['llama3.2:latest', 'qwen3:8b'] });
	});
});
