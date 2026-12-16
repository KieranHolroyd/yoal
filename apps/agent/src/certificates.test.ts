import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CertificateDelivery } from './certificates.ts';

function activation(relays: Array<{ host: string; upstream: string }>) {
	return { generation: 1, fingerprint: null, certificates: [], relays };
}

function delivery(dataDir: string, body: () => unknown) {
	const fetch = (async () => new Response(JSON.stringify(body()), { status: 200 })) as unknown as typeof globalThis.fetch;
	return new CertificateDelivery({ controlUrl: 'https://control.invalid', nodeToken: 'token', dataDir, fetch });
}

describe('CertificateDelivery change detection', () => {
	test('a relay that moves to another upstream with the same count is a change', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'certs-relay-'));
		try {
			let current = activation([{ host: 'app.example.test', upstream: 'http://100.64.0.1:8080' }]);
			const certs = delivery(dataDir, () => current);

			expect(await certs.refresh()).toBe(true);
			expect(certs.relays()).toEqual([{ host: 'app.example.test', upstream: 'http://100.64.0.1:8080' }]);

			current = activation([{ host: 'app.example.test', upstream: 'http://100.64.0.2:8080' }]);
			expect(await certs.refresh()).toBe(true);
			expect(certs.relays()).toEqual([{ host: 'app.example.test', upstream: 'http://100.64.0.2:8080' }]);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});

	test('the same relays in a different order are not a change', async () => {
		const dataDir = mkdtempSync(join(tmpdir(), 'certs-relay-'));
		try {
			const first = { host: 'a.example.test', upstream: 'http://100.64.0.1:8080' };
			const second = { host: 'b.example.test', upstream: 'http://100.64.0.2:8080' };
			let current = activation([first, second]);
			const certs = delivery(dataDir, () => current);

			expect(await certs.refresh()).toBe(true);
			current = activation([second, first]);
			expect(await certs.refresh()).toBe(false);
		} finally {
			rmSync(dataDir, { recursive: true, force: true });
		}
	});
});
