import { describe, expect, test } from 'bun:test';
import {
	workloadDesiredSchema,
	type FunctionModule,
	type FunctionRuntimeBinding,
	type WorkloadDesired,
} from '@yoal/contracts';
import {
	capnpText,
	renderWorkerdConfig,
} from './function-config.ts';

const SHA = 'c'.repeat(64);
const RELEASE_DIR = `/srv/yoal/releases/${SHA}`;

interface WorkloadOptions {
	main?: string;
	modules?: { name: string; type: FunctionModule['type'] }[];
	compatibilityFlags?: string[];
	bindings?: unknown[];
	memoryMb?: number;
}

/** A valid desired workload, parsed through the contract so the renderer sees exactly what a node sees. */
function functionWorkload(options: WorkloadOptions = {}): WorkloadDesired {
	const modules = options.modules ?? [{ name: 'index.js', type: 'esm' as const }];
	return workloadDesiredSchema.parse({
		id: 'wl_1',
		projectId: 'prj_1',
		projectSlug: 'api',
		deploymentId: 'dep_1',
		runtime: 'function',
		status: 'running',
		release: SHA,
		upstream: 'unix//run/yoal-workloads/prj_1.sock',
		memoryMb: options.memoryMb ?? 128,
		cpus: 1,
		port: 3000,
		healthPath: '/__yoal/health',
		socketActivation: true,
		activationVersion: SHA,
		function: {
			main: options.main ?? 'index.js',
			modules: modules.map((module) => ({ ...module, sha256: SHA })),
			compatibilityDate: '2026-10-01',
			compatibilityFlags: options.compatibilityFlags ?? [],
			bindings: (options.bindings ?? []) as FunctionRuntimeBinding[],
			workerdVersion: '1.20261106.1',
		},
	});
}

function render(
	workload: WorkloadDesired,
	releaseDir = RELEASE_DIR,
	env: Record<string, string> = {},
): string {
	return renderWorkerdConfig({ workload, releaseDir, env });
}

/**
 * The contract schema only admits phase-1 bindings, so a phase-2/3 binding has to be smuggled in
 * through a cast: this is the "the control plane already refused it, the renderer must not" case.
 */
function withBindings(bindings: unknown[]): WorkloadDesired {
	const workload = functionWorkload();
	return { ...workload, function: { ...workload.function!, bindings: bindings as FunctionRuntimeBinding[] } };
}

/** Everything from the `main` Worker service onwards: binding services declare their own modules. */
function mainWorker(config: string): string {
	const start = config.indexOf('    ( name = "main",');
	return start === -1 ? config : config.slice(start);
}

function bindingLines(config: string): string[] {
	return mainWorker(config)
		.split('\n')
		.map((line) => line.trim())
		.filter(
			(line) =>
				line.startsWith('( name = "') &&
				line.endsWith('),') &&
				!line.includes('= embed "') &&
				// The single-line `do-storage` service also looks like a binding line.
				!line.includes('disk = '),
		);
}

/** Every `"…"` literal in a rendered config, escapes included. */
function stringLiterals(source: string): string[] {
	return source.match(/"(?:[^"\\]|\\.)*"/g) ?? [];
}

describe('renderWorkerdConfig', () => {
	test('escapes JSON and text binding values safely', () => {
		const json = { quote: 'he said "hi"', path: 'C:\\tmp', line: 'line 1\nline 2', accent: 'é' };
		const config = render(
			withBindings([
				{ name: 'DATA', type: 'json', value: json },
				{ name: 'TEMPLATE', type: 'text', value: '100% $HOME ${USER} %d' },
			]),
		);
		expect(config).toContain(`json = ${capnpText(JSON.stringify(json))}`);
		expect(config).toContain('text = "100% $HOME ${USER} %d"');
		expect(bindingLines(config)[1]).toBe('( name = "TEMPLATE", text = "100% $HOME ${USER} %d" ),');
	});

	test('never puts a raw newline inside a string literal', () => {
		const values = [
			'first\nsecond',
			'crlf\r\nnext',
			'tab\there',
			'quote " and backslash \\',
			'non-ascii é ✓ 日本語',
			'control \u0001\u0002',
			'100% $HOME ${USER} %d',
		];
		const SAFE_LITERAL = /^"(?:[^"\\\u0000-\u001f\u007f]|\\["\\nrt]|\\x[0-9a-f]{2})*"$/;
		for (const value of values) {
			const config = render(withBindings([{ name: 'NOTE', type: 'text', value }]));
			const literals = stringLiterals(config);
			expect(literals.length).toBeGreaterThan(0);
			for (const literal of literals) {
				expect(literal).toMatch(SAFE_LITERAL);
				expect(literal).not.toContain('\n');
			}
			// The escaped value adds no lines: the literal is one line, like a plain value's.
			const plain = render(withBindings([{ name: 'NOTE', type: 'text', value: 'plain' }]));
			expect(config.split('\n').length).toBe(plain.split('\n').length);
		}
	});

	test('refuses a non-loopback app upstream instead of rendering it', () => {
		for (const upstream of [
			'10.1.2.3:5432',
			'http://example.com',
			'0.0.0.0:8080',
			'127.0.0.1',
			'127.0.0.1:99999',
			'127.0.0.1:0',
			'127.999.0.1:80',
			'unix:relative.sock',
			'',
		]) {
			const workload = withBindings([{ name: 'DB', type: 'app', project: 'db', upstream }]);
			expect(() => render(workload)).toThrow(/App binding "DB" has upstream/);
		}
	});

	test('matches the full rendered config', () => {
		const workload = functionWorkload({
			memoryMb: 256,
			modules: [
				{ name: 'index.js', type: 'esm' },
				{ name: 'lib/util.js', type: 'esm' },
			],
			compatibilityFlags: ['nodejs_compat'],
			bindings: [
				{ name: 'GREETING', type: 'text', value: 'hello world' },
				{ name: 'API_KEY', type: 'secret' },
				{ name: 'ADMIN', type: 'service', entrypoint: 'admin' },
				{ name: 'SHOP', type: 'app', project: 'shop', upstream: 'unix//run/yoal-workloads/prj_shop.sock' },
			],
		});
		expect(render(workload)).toBe(`# Yoal function host for workload wl_1 (project api).
# Rendered by the agent from desired state on every apply; local edits are overwritten.
# Module sources are embedded from the release at ${RELEASE_DIR} (via --import-path).

using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  v8Flags = ["--max-old-space-size=192"],
  structuredLogging = true,
  services = [
    ( name = "internet",
      network = ( allow = ["public"], deny = ["private"], tlsOptions = ( trustBrowserCas = true ) ) ),
    ( name = "app-0",
      external = ( address = "unix:/run/yoal-workloads/prj_shop.sock", http = () ) ),
    ( name = "tail-api",
      worker = (
        modules = [
          ( name = "tail.worker", esModule = embed "binding-tail" ),
        ],
        compatibilityDate = "2026-10-01",
        compatibilityFlags = [],
        bindings = [
          ( name = "SINK", service = "tail-sink" ),
          ( name = "WORKLOAD_ID", text = "wl_1" ),
          ( name = "PROJECT_ID", text = "prj_1" ),
        ],
      ) ),
    ( name = "tail-sink",
      external = ( address = "127.0.0.1:8085", http = () ) ),
    ( name = "main",
      worker = (
        modules = [
          ( name = "function-shim", esModule = embed "function-shim" ),
          ( name = "index.js", esModule = embed "/${SHA}/index.js" ),
          ( name = "lib/util.js", esModule = embed "/${SHA}/lib/util.js" ),
        ],
        compatibilityDate = "2026-10-01",
        compatibilityFlags = [ "nodejs_compat" ],
        globalOutbound = "internet",
        tails = [ "tail-api" ],
        bindings = [
          ( name = "GREETING", text = "hello world" ),
          ( name = "API_KEY", fromEnvironment = "API_KEY" ),
          ( name = "ADMIN", service = ( name = "main", entrypoint = "admin" ) ),
          ( name = "SHOP", service = "app-0" ),
        ],
      ) )
  ],
  sockets = [ ( name = "http", http = (), service = "main" ) ],
);
`);
	});
});
