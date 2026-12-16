import { describe, expect, mock, test } from 'bun:test';
import type { RequestEvent } from '@sveltejs/kit';

// hosted.ts reads the platform origin from config, which needs the SvelteKit runtime; stub it out.
mock.module('#lib/server/config.js', () => ({ platformOrigin: 'https://control.example.test' }));

const { clientKey } = await import('./hosted.ts');

/** A request event as the unix-socket adapter produces it: no peer address, so getClientAddress throws. */
function socketEvent(headers: Record<string, string> = {}): RequestEvent {
	return {
		request: new Request('https://pool.example.test/', { headers }),
		getClientAddress() {
			throw new Error('Address unavailable');
		}
	} as unknown as RequestEvent;
}

describe('pool client key (bug #27)', () => {
	test('uses the peer address when the adapter provides one', () => {
		const event = { getClientAddress: () => '203.0.113.7' } as unknown as RequestEvent;
		expect(clientKey(event)).toBe('203.0.113.7');
	});

	test('falls back to the proxy headers on a unix socket, not one shared bucket', () => {
		expect(clientKey(socketEvent({ 'x-forwarded-for': '198.51.100.4, 10.0.0.1' }))).toBe('198.51.100.4');
		expect(clientKey(socketEvent({ 'x-real-ip': '198.51.100.9' }))).toBe('198.51.100.9');
		expect(clientKey(socketEvent({ 'cf-connecting-ip': '192.0.2.1', 'x-forwarded-for': '198.51.100.4' }))).toBe(
			'192.0.2.1'
		);
	});

	test('distinct visitors get distinct keys', () => {
		const a = clientKey(socketEvent({ 'x-forwarded-for': '198.51.100.4' }));
		const b = clientKey(socketEvent({ 'x-forwarded-for': '198.51.100.5' }));
		expect(a).not.toBe(b);
	});

	test('only a request with no address at all shares the constant key', () => {
		expect(clientKey(socketEvent())).toBe('unknown');
		expect(clientKey(socketEvent({ 'x-forwarded-for': '' }))).toBe('unknown');
	});
});
