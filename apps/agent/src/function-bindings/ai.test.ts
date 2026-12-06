import { describe, expect, test } from 'bun:test';
import { AI_BINDING_FILE, renderAiBinding } from './ai.ts';
import type { BindingRenderContext } from './types.ts';

describe('Functions env.AI binding renderer (N3)', () => {
	test('renders Ai WorkerEntrypoint reading YOAL_AI_URL and YOAL_AI_KEY from environment with zero inline secrets', () => {
		const workload = {
			id: 'wrk_fn1',
			function: {
				compatibilityDate: '2026-10-01',
			},
		} as unknown as BindingRenderContext['workload'];

		const rendered = renderAiBinding({
			binding: { type: 'ai', name: 'AI', baseUrl: 'https://ai.sites.test/v1' },
			index: 0,
			workload,
			env: {},
		});

		expect(rendered.files[AI_BINDING_FILE]).toContain('export class Ai extends WorkerEntrypoint');
		expect(rendered.files[AI_BINDING_FILE]).toContain('async run(');
		expect(rendered.mainBindings).toEqual([
			'        ( name = "AI", service = ( name = "ai-0", entrypoint = "Ai" ) )',
		]);
		expect(rendered.services[0]).toContain('fromEnvironment = "YOAL_AI_KEY"');
		expect(rendered.services[0]).toContain('fromEnvironment = "YOAL_AI_URL"');
		expect(rendered.services[0]).toContain('text = "https://ai.sites.test/v1"');
		expect(rendered.requiresDurableStorage).toBe(false);
	});
});
