import { describe, expect, test } from 'bun:test';
import {
	escapeEnvValue,
	quoteSystemdArg,
	renderContainerUnit,
	renderDatabaseUnit,
	renderEnvFile,
	renderExecStart,
	renderProcessUnit,
} from './units.ts';
import { parseWorkload, type WorkloadDesired } from './validate.ts';

const SHA = 'a'.repeat(64);

function workload(overrides: Record<string, unknown> = {}): WorkloadDesired {
	return parseWorkload({
		id: 'wld_abc123',
		projectId: 'prj_abc123',
		projectSlug: 'my-app',
		deploymentId: 'dep_abc123',
		runtime: 'process',
		status: 'running',
		release: SHA,
		upstream: 'unix//run/yoal-workloads/prj_abc123.sock',
		memoryMb: 256,
		cpus: 1.5,
		port: 3000,
		healthPath: '/health',
		socketActivation: true,
		activationVersion: 'b'.repeat(64),
		env: { NODE_ENV: 'production' },
		secrets: [],
		dataSizeMb: null,
		...overrides,
	});
}

describe('process unit', () => {
	test('is hardened and runs from the release directory', () => {
		const unit = renderProcessUnit({
			workload: workload(),
			releaseDir: '/srv/yoal/releases/' + SHA,
			envFile: '/run/yoal-workloads/wld_abc123/env',
			secrets: [],
			command: ['bun', 'run', 'start'],
			envNames: ['NODE_ENV'],
		});

		for (const expected of [
			'DynamicUser=yes',
			'StateDirectory=yoal-workloads/wld_abc123',
			`WorkingDirectory=/srv/yoal/releases/${SHA}`,
			'EnvironmentFile=-/run/yoal-workloads/wld_abc123/env',
			'MemoryMax=256M',
			'CPUQuota=150%',
			'Slice=yoal-workloads.slice',
			'Restart=on-failure',
			'NoNewPrivileges=yes',
			'ProtectSystem=strict',
			'PrivateTmp=yes',
			'ProtectHome=yes',
			'CapabilityBoundingSet=',
		]) {
			expect(unit).toContain(expected);
		}
		// Socket-activated services have no [Install] of their own.
		expect(unit).not.toContain('[Install]');
		// No shell is involved.
		expect(unit).toContain('ExecStart=/usr/bin/env "bun" "run" "start"');
		expect(unit).not.toContain('sh -c');
	});

	test('escapes systemd variable/specifier expansion in argv', () => {
		const unit = renderProcessUnit({
			workload: workload(),
			releaseDir: '/srv/yoal/releases/' + SHA,
			envFile: '/run/yoal-workloads/wld_abc123/env',
			secrets: [],
			command: ['bun', 'run', '--flag=$HOME%n', 'quote"and\\slash'],
			envNames: [],
		});
		expect(unit).toContain('--flag=$$HOME%%n');
		expect(unit).toContain('quote\\"and\\\\slash');
	});
});

describe('container unit', () => {
	test('renders a Quadlet with the same caps as a process unit', () => {
		const unit = renderContainerUnit({
			workload: workload({
				runtime: 'container',
				release: null,
				image: 'ghcr.io/acme/app:1.2.3',
				secrets: [{ name: 'TLS_KEY', delivery: 'file' }],
				socketActivation: false,
			}),
			image: 'ghcr.io/acme/app:1.2.3',
			envFile: '/run/yoal-workloads/wld_abc123/env',
			dataDir: '/var/lib/yoal-workloads/wld_abc123',
			secretsDir: '/run/yoal-workloads/wld_abc123/secrets',
		});
		expect(unit).toContain('Image=ghcr.io/acme/app:1.2.3');
		expect(unit).toContain('PublishPort=127.0.0.1:3000:3000');
		expect(unit).toContain('EnvironmentFile=/run/yoal-workloads/wld_abc123/env');
		expect(unit).toContain('Volume=/var/lib/yoal-workloads/wld_abc123:/data:Z,U');
		expect(unit).toContain('Volume=/run/yoal-workloads/wld_abc123/secrets:/run/yoal-secrets:ro,Z,U');
		// Container root is an unprivileged host uid, not host root.
		expect(unit).toContain('UserNS=auto:size=65536');
		expect(unit).toContain('Environment=TLS_KEY_FILE=/run/yoal-secrets/TLS_KEY');
		expect(unit).toContain('DropCapability=all');
		expect(unit).toContain('NoNewPrivileges=true');
		expect(unit).toContain('MemoryMax=256M');
		expect(unit).toContain('CPUQuota=150%');
		expect(unit).toContain('Slice=yoal-workloads.slice');
		expect(unit).toContain('WantedBy=default.target');
		// Every container joins the shared network, so it can reach databases by alias.
		expect(unit).toContain('Network=yoal-workloads.network');
		expect(unit).not.toContain('--network-alias=');
		expect(unit).not.toContain('User=');
	});
});

describe('database unit', () => {
	const DB_ID = 'db_0123456789abcdef0123456789abcdef';
	function database(overrides: Record<string, unknown> = {}): WorkloadDesired {
		return workload({
			id: DB_ID,
			projectId: DB_ID,
			projectSlug: 'orders',
			deploymentId: DB_ID,
			runtime: 'container',
			release: null,
			image: 'docker.io/library/postgres:17-alpine',
			port: 15432,
			memoryMb: 512,
			cpus: 0.5,
			healthPath: '/',
			socketActivation: false,
			env: { POSTGRES_USER: 'orders' },
			database: { engine: 'postgres', version: '17' },
			...overrides,
		});
	}

	test('renders the fixed profile with loopback-only publishing', () => {
		const options = {
			workload: database(),
			envFile: `/run/yoal-workloads/${DB_ID}/env`,
			dataDir: `/var/lib/yoal-workloads/${DB_ID}`,
		};
		const unit = renderDatabaseUnit(options);
		for (const expected of [
			`ContainerName=yoal-workload-${DB_ID}`,
			'Image=docker.io/library/postgres:17-alpine',
			'User=70:70',
			'PublishPort=127.0.0.1:15432:5432',
			'Network=yoal-workloads.network',
			'PodmanArgs="--network-alias=db-0123456789abcdef0123456789abcdef"',
			`EnvironmentFile=/run/yoal-workloads/${DB_ID}/env`,
			`Volume=/var/lib/yoal-workloads/${DB_ID}:/data:Z`,
			'Tmpfs=/var/run/postgresql:rw,size=8m,mode=1777',
			'Tmpfs=/tmp:rw,size=64m',
			'DropCapability=all',
			'NoNewPrivileges=true',
			'ReadOnly=true',
			'Restart=on-failure',
			'TimeoutStartSec=600',
			'TimeoutStopSec=120',
			'MemoryMax=512M',
			'CPUQuota=50%',
			'Slice=yoal-workloads.slice',
		]) {
			expect(unit).toContain(expected);
		}
		expect(unit.match(/^PublishPort=/gm)).toHaveLength(1);
		expect(unit).not.toContain('yoal-secrets');
		// The generic renderer switches to the same profile.
		expect(renderContainerUnit({ ...options, image: 'ignored', secretsDir: '/run/x/secrets' })).toBe(unit);
	});
});

describe('env files and argv quoting', () => {
	test('quotes values and escapes newlines/backslashes', () => {
		expect(escapeEnvValue('plain')).toBe('"plain"');
		expect(escapeEnvValue('a"b\\c')).toBe('"a\\"b\\\\c"');
		expect(escapeEnvValue('line1\nline2')).toBe('"line1\\nline2"');
		expect(renderEnvFile({ B: '2', A: '1' })).toBe('A="1"\nB="2"\n');
		expect(renderEnvFile({})).toBe('');
		// Empty values are explicit and bare.
		expect(renderEnvFile({ EMPTY: '', A: 'x' })).toBe('A="x"\nEMPTY=\n');
	});

	test('always quotes argv elements', () => {
		expect(quoteSystemdArg('simple')).toBe('"simple"');
		expect(renderExecStart(['/bin/echo', 'hi there'])).toBe('"/bin/echo" "hi there"');
		expect(renderExecStart(['bun', 'run'])).toBe('/usr/bin/env "bun" "run"');
	});
});
