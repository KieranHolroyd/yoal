import { describe, expect, test } from 'bun:test';
import { verifyWebhookSignature } from '../../webhook-signature.ts';
import { describeSteeringConformance, steeringContext, steeringNode } from '../conformance.ts';
import type { SteeringDriverContext, SteeringNode } from '../types.ts';
import { WebhookDriver, webhookConfigFindings, type WebhookConfig } from './driver.ts';

const NOW = Date.parse('2026-11-20T12:00:00Z');
const SECRET = 'whsec_test_only_never_returned';
const config: WebhookConfig = { url: 'https://ops.example.com/yoal/steering', allowHosts: ['ops.example.com'] };

class FakeFetch {
	readonly calls: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
	response: (call: number) => Response | Promise<Response> = () => Response.json({ accepted: true });
	fail: Error | null = null;

	readonly fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
		const url = String(input);
		const headers = Object.fromEntries(new Headers(init?.headers ?? {}).entries());
		const body = typeof init?.body === 'string' ? init.body : '';
		this.calls.push({ url, body, headers });
		if (this.fail) throw this.fail;
		return this.response(this.calls.length);
	};
}

function fleet(overrides: Array<Partial<SteeringNode>> = [{}, {}, {}]): SteeringNode[] {
	return overrides.map((entry, index) =>
		steeringNode({
			id: `node-${index + 1}`,
			name: `node-${index + 1}`,
			zone: String.fromCharCode(97 + index),
			address: `192.0.2.${index + 10}`,
			...entry,
		}),
	);
}

function create(options: {
	context?: SteeringDriverContext;
	config?: WebhookConfig | null;
	fetch?: FakeFetch;
	secret?: () => string | null;
} = {}): { driver: WebhookDriver; transport: FakeFetch } {
	const transport = options.fetch ?? new FakeFetch();
	return {
		driver: new WebhookDriver(options.context ?? steeringContext(fleet()), {
			config: options.config === undefined ? config : options.config,
			secret: options.secret ?? (() => SECRET),
			fetchImpl: transport.fetch as typeof fetch,
			timeoutMs: 1_000,
			retryDelaysMs: [5_000, 15_000],
		}),
		transport,
	};
}

describeSteeringConformance('webhook', {
	create: (context) => create({ context }).driver,
});

describe('webhook driver (H18)', () => {
	test('POSTs the signed desired set and never puts the secret in the body', async () => {
		const { driver, transport } = create();
		await driver.desired();
		expect(transport.calls).toHaveLength(1);
		const call = transport.calls[0]!;
		expect(call.url).toBe(config.url);
		expect(call.body).not.toContain(SECRET);
		const payload = JSON.parse(call.body) as { kind: string; ingress: { healthy: string[]; serving: string[]; nodes: unknown[] } };
		expect(payload.kind).toBe('webhook');
		expect(payload.ingress.healthy).toEqual(['node-1', 'node-2', 'node-3']);
		expect(payload.ingress.serving).toEqual(['node-1', 'node-2', 'node-3']);
		expect(payload.ingress.nodes).toHaveLength(3);
		expect(verifyWebhookSignature(SECRET, call.body, call.headers['x-yoal-signature'], { nowMs: NOW })).toBe(true);
		expect(verifyWebhookSignature('a-different-secret', call.body, call.headers['x-yoal-signature'], { nowMs: NOW })).toBe(false);
	});
});

describe('webhook private-network guard (bug #40)', () => {
	const findingsFor = (url: string) => webhookConfigFindings({ url, allowHosts: [], allowPrivateNetwork: false });
	const isBlocked = (url: string) => findingsFor(url).some((finding) => finding.includes('loopback or private'));

	test.each([
		'https://[::ffff:127.0.0.1]/',
		'https://[::ffff:a9fe:a9fe]/',
		'https://[::]/',
		'https://100.64.0.1/',
		'https://192.0.0.1/',
		'https://198.18.0.1/',
		'https://224.0.0.1/',
		'https://[ff02::1]/',
		'https://127.0.0.1/',
		'https://169.254.169.254/',
	])('blocks %s', (url) => {
		expect(isBlocked(url)).toBe(true);
	});

	test('still allows public hosts and IP literals', () => {
		expect(isBlocked('https://hooks.example.com/')).toBe(false);
		expect(isBlocked('https://8.8.8.8/')).toBe(false);
		expect(isBlocked('https://[2606:4700:4700::1111]/')).toBe(false);
	});
});
