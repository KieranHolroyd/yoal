import { describe, expect, test } from 'bun:test';
import { parseComposeDocument } from './compose.ts';

describe('compose parser', () => {
	test('refuses privileged containers, host networking and capabilities', () => {
		const parsed = parseComposeDocument(`
services:
  root:
    image: alpine:3.20
    privileged: true
    network_mode: host
    cap_add: [SYS_ADMIN]
`);
		expect(parsed.unsupported.map((entry) => entry.path)).toEqual([
			'services.root.privileged',
			'services.root.network_mode',
			'services.root.cap_add',
		]);
	});
});
