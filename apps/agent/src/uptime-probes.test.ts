import { describe, expect, test } from 'bun:test';
import type { AgentUptimeCheck } from '@yoal/contracts';
import { isPrivateAddress, UptimeProbeRunner } from './uptime-probes.ts';

const check: AgentUptimeCheck = {
	ruleId: 'alr_1',
	url: 'https://shop.example.com/health',
	method: 'GET',
	expectedStatus: [],
	bodyContains: 'ok',
	timeoutSeconds: 5,
	intervalSeconds: 60,
};

function harness(answer: (url: string, init: RequestInit & { tls?: { serverName?: string } }) => Response) {
	let clock = 1_000_000;
	const calls: Array<{ url: string; init: RequestInit & { tls?: { serverName?: string } } }> = [];
	const runner = new UptimeProbeRunner({
		controlUrl: 'https://control.test/',
		nodeToken: 'tok',
		now: () => clock,
		resolveHost: async (host) => (host === 'internal.example.com' ? ['192.168.1.4'] : ['93.184.216.34']),
		fetch: async (url, init) => {
			calls.push({ url, init });
			if (url === 'https://control.test/api/agent/uptime' && !init.method) return Response.json({ checks: [check] });
			if (url === 'https://control.test/api/agent/uptime') return Response.json({ accepted: 1 });
			return answer(url, init);
		},
	});
	return { runner, calls, advance: (ms: number) => (clock += ms) };
}

describe('agent uptime probes (D424)', () => {
	test('fetches checks, probes on the interval and posts results', async () => {
		const { runner, calls, advance } = harness(() => new Response('all ok', { status: 200 }));
		const signal = new AbortController().signal;
		expect(await runner.tick(signal)).toBe(1);
		await runner.settled();
		advance(5_000);
		expect(await runner.tick(signal)).toBe(0);
		const probe = calls.find((call) => call.url.startsWith('https://93.184.216.34'));
		expect(probe?.url).toBe('https://93.184.216.34/health');
		expect(probe?.init.tls?.serverName).toBe('shop.example.com');
		expect((probe?.init.headers as Record<string, string>).host).toBe('shop.example.com');
		const post = calls.find((call) => call.init.method === 'POST');
		expect(JSON.parse(String(post?.init.body))).toMatchObject({ results: [{ ruleId: 'alr_1', ok: true, status: 200 }] });
		advance(60_000);
		expect(await runner.tick(signal)).toBe(1);
	});

	test('judges status and body, and refuses private destinations', async () => {
		const { runner } = harness(() => new Response('maintenance', { status: 200 }));
		expect(await runner.probe(check)).toMatchObject({ ok: false, error: 'The body does not contain "ok"' });
		expect(await runner.probe({ ...check, url: 'https://internal.example.com/' })).toMatchObject({ ok: false, error: expect.stringMatching(/private address/) });
		expect(await runner.probe({ ...check, url: 'http://localhost/' })).toMatchObject({ ok: false, error: expect.stringMatching(/private name/) });
		const down = harness(() => new Response('', { status: 503 }));
		expect(await down.runner.probe({ ...check, bodyContains: '' })).toMatchObject({ ok: false, status: 503, error: 'HTTP 503' });
	});

	test('reads only a bounded prefix of a large body and cancels the rest', async () => {
		const chunkBytes = 64 * 1024;
		const totalChunks = 1024; // 64 MiB if it were all read
		let pulls = 0;
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls >= totalChunks) return controller.close();
				pulls += 1;
				controller.enqueue(new Uint8Array(chunkBytes).fill(0x78));
			},
			cancel() {
				cancelled = true;
			},
		});
		const { runner } = harness(() => new Response(stream, { status: 200 }));
		expect(await runner.probe(check)).toMatchObject({ ok: false, status: 200, error: 'The body does not contain "ok"' });
		expect(pulls).toBeLessThanOrEqual(5);
		expect(cancelled).toBe(true);
	});

	test('private ranges', () => {
		for (const address of ['10.1.1.1', '127.0.0.1', '172.20.0.1', '192.168.0.9', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1']) expect(isPrivateAddress(address)).toBe(true);
		for (const address of ['93.184.216.34', '1.1.1.1', '2606:4700::1111']) expect(isPrivateAddress(address)).toBe(false);
	});
});
