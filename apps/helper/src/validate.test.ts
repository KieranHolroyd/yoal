import { describe, expect, test } from 'bun:test';
import { functionBindingTypes } from '../../../packages/contracts/src/function.ts';
import {
	FUNCTION_BINDING_TYPES,
	assertCommand,
	assertId,
	assertImage,
	assertRelativePath,
	parseActivation,
	parseWorkload,
	ValidationError,
} from './validate.ts';

const SHA = 'a'.repeat(64);

export function workloadInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		id: 'wld_abc123',
		projectId: 'prj_abc123',
		projectSlug: 'my-app',
		deploymentId: 'dep_abc123',
		runtime: 'process',
		status: 'running',
		release: SHA,
		upstream: 'unix//run/yoal-workloads/prj_abc123.sock',
		memoryMb: 256,
		cpus: 1,
		port: 3000,
		healthPath: '/health',
		socketActivation: true,
		activationVersion: 'b'.repeat(64),
		env: { NODE_ENV: 'production' },
		secrets: [{ name: 'DATABASE_URL', delivery: 'env' }],
		dataSizeMb: null,
		...overrides,
	};
}

export function activationInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		workloadId: 'wld_abc123',
		activationVersion: 'b'.repeat(64),
		env: { DATABASE_URL: 'postgres://example' },
		files: {},
		...overrides,
	};
}

describe('identifiers', () => {
	test('accepts safe ids and rejects separators or traversal', () => {
		expect(assertId('wld_abc-123')).toBe('wld_abc-123');
		for (const value of ['../etc', 'a/b', 'a b', 'a.b', '', 'x\n']) {
			expect(() => assertId(value)).toThrow(ValidationError);
		}
	});

	test('relative paths cannot escape or use absolute paths', () => {
		expect(assertRelativePath('secrets/token')).toBe('secrets/token');
		for (const value of ['/etc/passwd', '../escape', 'a//b', 'a\\b', 'a b']) {
			expect(() => assertRelativePath(value)).toThrow(ValidationError);
		}
	});
});

describe('field validation', () => {
	test('commands are argv arrays with no control characters', () => {
		expect(assertCommand(['bun', 'run', 'start'])).toEqual(['bun', 'run', 'start']);
		expect(() => assertCommand('bun run start')).toThrow(ValidationError);
		expect(() => assertCommand([])).toThrow(ValidationError);
		expect(() => assertCommand(['sh', '-c', 'echo\nrm -rf /'])).toThrow(ValidationError);
		expect(() => assertCommand(['sh', '-c', 'a\tb'])).toThrow(/control/);
	});

	test('images are OCI refs, not shell fragments', () => {
		expect(assertImage('ghcr.io/acme/app:1.2.3')).toBe('ghcr.io/acme/app:1.2.3');
		expect(assertImage('localhost:5000/team/app:1.0')).toBe('localhost:5000/team/app:1.0');
		expect(assertImage('nginx@sha256:' + SHA)).toBe(`nginx@sha256:${SHA}`);
		for (const value of ['Nginx', 'app;rm -rf /', '../app', 'app:..', ''] ) {
			expect(() => assertImage(value)).toThrow(ValidationError);
		}
	});
});

describe('parseWorkload', () => {
	test('rejects duplicate secret names and malformed secrets', () => {
		expect(() =>
			parseWorkload(
				workloadInput({
					secrets: [
						{ name: 'TOKEN', delivery: 'env' },
						{ name: 'TOKEN', delivery: 'file' },
					],
				}),
			),
		).toThrow(/Duplicate/);
		expect(() => parseWorkload(workloadInput({ secrets: [{ name: 'token', delivery: 'env' }] }))).toThrow(
			ValidationError,
		);
	});
});

describe('workload.addHosts (HA-PLAN H24)', () => {
	const container = () => workloadInput({ runtime: 'container', release: null, image: 'ghcr.io/acme/app:1.2.3' });

	test('refuses injection, arbitrary names, public addresses and duplicate names', () => {
		const add = (host: string, address: string) => parseWorkload({ ...container(), addHosts: [{ host, address }] });
		expect(() => add('db-1:10.0.0.1\nExec=/bin/sh', '10.89.0.1')).toThrow(/managed service alias/);
		expect(() => add('db.example.com', '10.89.0.1')).toThrow(/managed service alias/);
		expect(() => add('DB-db_1', '10.89.0.1')).toThrow(/managed service alias/);
		expect(() => add('db-db_1', '8.8.8.8')).toThrow(/private IPv4/);
		expect(() => add('db-db_1', '10.89.0.1 evil')).toThrow(/private IPv4/);
		expect(() =>
			parseWorkload({
				...container(),
				addHosts: [
					{ host: 'db-db_1', address: '10.89.0.1' },
					{ host: 'db-db_1', address: '10.89.0.2' },
				],
			}),
		).toThrow(/names db-db_1 twice/);
	});
});

const DB_ID = 'db_0123456789ABCDEF0123456789abcdef';

export function databaseInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return workloadInput({
		id: DB_ID,
		projectId: DB_ID,
		projectSlug: 'orders',
		deploymentId: DB_ID,
		runtime: 'container',
		release: null,
		image: 'docker.io/library/postgres:17-alpine',
		upstream: '127.0.0.1:15432',
		port: 15432,
		healthPath: '/',
		socketActivation: false,
		env: { POSTGRES_USER: 'orders', POSTGRES_DB: 'orders', PGDATA: '/data/pgdata' },
		secrets: [],
		database: { engine: 'postgres', version: '17' },
		...overrides,
	});
}

describe('database profile', () => {
	test('the image is derived, never taken from the wire', () => {
		for (const image of [
			'docker.io/library/postgres:16-alpine',
			'postgres:17-alpine',
			'ghcr.io/evil/postgres:17-alpine',
			'docker.io/library/postgres:17',
		]) {
			expect(() => parseWorkload(databaseInput({ image }))).toThrow(/workload.image must be/);
		}
		expect(() => parseWorkload(databaseInput({ image: undefined }))).toThrow(ValidationError);
	});

	test('databases cannot mount file secrets', () => {
		expect(() =>
			parseWorkload(databaseInput({ secrets: [{ name: 'TLS_KEY', delivery: 'file' }] })),
		).toThrow(/file secrets/);
	});
});

describe('parseActivation', () => {
	test('rejects a version mismatch and an undeclared file secret', () => {
		const workload = parseWorkload(workloadInput());
		expect(() => parseActivation(activationInput({ workloadId: 'wld_other' }), workload)).toThrow(
			/workloadId/,
		);
		expect(() => parseActivation(activationInput({ activationVersion: SHA }), workload)).toThrow(
			/activationVersion/,
		);
		expect(() => parseActivation(activationInput({ files: { TLS_KEY: 'x' } }), workload)).toThrow(
			/not a file secret/,
		);
	});
});

describe('registry credentials (docs/REGISTRY.md R2)', () => {
	const container = () =>
		parseWorkload(
			workloadInput({
				runtime: 'container',
				release: null,
				image: 'ghcr.io/acme/app@sha256:' + 'c'.repeat(64),
				socketActivation: false,
				upstream: '127.0.0.1:3000',
			}),
		);
	const auth = [{ registry: 'ghcr.io', username: 'robot', password: 'pat:with:colons' }];

	test('refuses credentials for other runtimes and malformed entries', () => {
		expect(() => parseActivation(activationInput({ registryAuth: auth }), parseWorkload(workloadInput()))).toThrow(
			/only for container/,
		);
		const bad = (entry: Record<string, unknown>) =>
			parseActivation(activationInput({ registryAuth: [{ ...auth[0], ...entry }] }), container());
		expect(() => bad({ registry: 'https://ghcr.io' })).toThrow(/registry host/);
		expect(() => bad({ username: 'a:b' })).toThrow(/contains ":"/);
		expect(() => bad({ password: '' })).toThrow(ValidationError);
		expect(() =>
			parseActivation(activationInput({ registryAuth: [auth[0], auth[0]] }), container()),
		).toThrow(/repeats/);
		expect(() =>
			parseActivation(
				activationInput({ registryAuth: Array.from({ length: 9 }, (_, i) => ({ ...auth[0], registry: `r${i}.io` })) }),
				container(),
			),
		).toThrow(/at most 8/);
	});
});

describe('per-org network fields', () => {
	test('rejects a network name that does not belong to the org', () => {
		expect(() =>
			parseWorkload(workloadInput({ orgId: 'org_1', networkName: 'yoal-org-org_2' })),
		).toThrow(/derived/);
		expect(() =>
			parseWorkload(workloadInput({ networkName: 'host' })),
		).toThrow(/yoal-workloads/);
	});
});
describe('app volume desired state', () => {
	test('rejects reserved mount points, traversal and duplicate mounts', () => {
		const withVolumes = (volumes: unknown) =>
			parseWorkload(workloadInput({ volumes }));
		expect(() => withVolumes([{ id: 'av_1', mountPath: '/etc' }])).toThrow(/reserved|inside/);
		expect(() => withVolumes([{ id: 'av_1', mountPath: '/var/lib/../etc' }])).toThrow(/normalized/);
		expect(() => withVolumes([{ id: 'av_1', mountPath: '/data' }])).toThrow(/reserved|broad/);
		expect(() =>
			withVolumes([
				{ id: 'av_1', mountPath: '/var/lib/app' },
				{ id: 'av_2', mountPath: '/var/lib/app' },
			]),
		).toThrow(/same path/);
		expect(() =>
			withVolumes([{ id: 'av_1', mountPath: '/var/lib/app', backing: 'node_volume' }]),
		).toThrow(/nodeVolumeId/);
	});
});

test('every function binding the control plane can send is one the helper accepts', () => {
	expect([...FUNCTION_BINDING_TYPES].sort()).toEqual([...functionBindingTypes].sort());
});
