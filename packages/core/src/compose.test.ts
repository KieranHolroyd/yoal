import { describe, expect, test } from 'bun:test';
import { inspectCompose, parseComposeDocument } from './compose.ts';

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

	test('inspectCompose lists every unsupported key even when a later check throws (D391)', () => {
		const inspection = inspectCompose(`
services:
  web:
    build: .
    ports: ["3000"]
  worker:
    image: alpine:3.20
    env_file: .env
    volumes: ["./data:/data"]
x-yoal:
  routes:
    - service: web
      port: 3000
`);
		expect(inspection.services).toEqual(['web', 'worker']);
		expect(inspection.usesBuild).toBe(true);
		expect(inspection.unsupported.map((entry) => entry.path)).toEqual([
			'services.web.build',
			'services.worker.env_file',
			'services.worker.volumes[0]',
		]);
		// The route names a service that was skipped (it has no image), so parsing stopped there.
		expect(inspection.error).toContain('web');
	});

	test('inspectCompose of a supported file has no unsupported entries', () => {
		const inspection = inspectCompose('services:\n  web:\n    image: nginx:1.27\n    ports: ["80"]\n');
		expect(inspection).toMatchObject({ services: ['web'], unsupported: [], error: null, usesBuild: false });
	});

	test('inspectCompose never throws on bad YAML', () => {
		expect(inspectCompose('services: [').error).not.toBeNull();
	});
});
