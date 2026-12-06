import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { controlPlaneCaddyfile, type CaddyfileHost } from './caddyfile.ts';

/**
 * HA-PLAN Wave 1 F12 and its review. With Caddy already installed, the installer kept the package's
 * stock Caddyfile, whose admin API listens on TCP :2019: the agent could not drive Caddy, and a
 * TCP admin API on a node is a hole. The installer now writes its bootstrap file, but only where
 * that is safe: Caddy runs as `caddy.service`, and on the control plane it is the first install, the
 * file is the package's own, or the operator asked with --replace-caddyfile.
 */
const STOCK = `# The Caddyfile is an easy way to configure your Caddy web server.
:80 {
	root * /usr/share/caddy
	file_server
}
`;
const md5 = (text: string) => createHash('md5').update(text).digest('hex');

let dir: string | undefined;
afterEach(() => {
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

/** A host: its Caddyfile, which Caddy unit is loaded, and what dpkg says the package shipped. */
function host(
	content: string | null,
	options: { unit?: 'caddy.service' | 'yoal-caddy.service' | null; shipped?: string | null; mode?: number; onPath?: string | null } = {},
) {
	const root = mkdtempSync(join(tmpdir(), 'yoal-caddyfile-'));
	dir = root;
	const path = join(root, 'Caddyfile');
	if (content !== null) {
		writeFileSync(path, content);
		if (options.mode !== undefined) chmodSync(path, options.mode);
	}
	const unit = options.unit === undefined ? 'caddy.service' : options.unit;
	const shipped = options.shipped === undefined ? STOCK : options.shipped;
	const onPath = options.onPath === undefined ? (unit === 'caddy.service' ? '/usr/bin/caddy' : null) : options.onPath;
	const calls: string[][] = [];
	const logs: string[] = [];
	const deps: CaddyfileHost = {
		path,
		run: (cmd) => void calls.push(cmd),
		capture: (cmd) => {
			if (cmd[0] === 'systemctl' && cmd.includes('LoadState')) return cmd.at(-1) === unit ? 'loaded' : 'not-found';
			if (cmd[0] === 'dpkg-query') return shipped === null ? null : ` ${path} ${md5(shipped)}\n /etc/caddy/other 0\n`;
			if (cmd[0] === 'sh' && cmd.at(-1) === 'command -v caddy') return onPath;
			if (cmd[0] === 'systemctl' && cmd.includes('ExecStart') && cmd.at(-1) === unit)
				return unit === 'yoal-caddy.service'
					? '{ path=/opt/yoal/current/caddy/caddy ; argv[]=/opt/yoal/current/caddy/caddy run --resume ; }'
					: '{ path=/usr/bin/caddy ; argv[]=/usr/bin/caddy run --environ ; }';
			return null;
		},
		log: (line) => void logs.push(line),
		now: () => 1234,
	};
	return { path, calls, logs, deps };
}
const restarted = [
	['systemctl', 'enable', 'caddy.service'],
	['systemctl', 'restart', 'caddy.service'],
];

describe('control-plane install (F12)', () => {
	test('a host whose proxy is yoal-caddy.service is left alone: no second Caddy', () => {
		const t = host(STOCK, { unit: 'yoal-caddy.service' });
		expect(controlPlaneCaddyfile({ ...t.deps, firstInstall: true, force: true })).toBe(false);
		expect(readFileSync(t.path, 'utf8')).toBe(STOCK);
		expect(existsSync(`${t.path}.dist`)).toBe(false);
		expect(t.calls).toEqual([]);
		expect(t.logs.join('\n')).toContain('yoal-caddy.service');
	});

	test('an existing install with its own Caddyfile is left alone with a warning', () => {
		const custom = '{\n\tadmin localhost:2019\n}\nexample.test {\n\trespond "mine"\n}\n';
		const t = host(custom);
		expect(controlPlaneCaddyfile({ ...t.deps, firstInstall: false, force: false })).toBe(false);
		expect(readFileSync(t.path, 'utf8')).toBe(custom);
		expect(t.calls).toEqual([]);
		expect(t.logs.join('\n')).toContain('--replace-caddyfile');
		// …unless the operator asks.
		expect(controlPlaneCaddyfile({ ...t.deps, firstInstall: false, force: true })).toBe(true);
		expect(readFileSync(`${t.path}.dist`, 'utf8')).toBe(custom);
		expect(t.calls).toEqual(restarted);
	});
});

describe('installer wiring', () => {
	test('main.ts uses these entry points and parses --replace-caddyfile', () => {
		const main = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
		expect(main).toContain('controlPlaneCaddyfile({');
		expect(main).toContain('workerCaddyfile({');
		expect(main).toContain("has('--replace-caddyfile')");
		expect(main).not.toContain('ensureNodeCaddyfile(');
		// Every enable or restart of the packaged unit goes through enableStockCaddy, and the package
		// is installed only when the host has no Caddy at all.
		expect(main).not.toMatch(/run\('systemctl', \['(enable|restart)', 'caddy'\]/);
		expect(main).toContain('needsCaddyPackage(');
		expect(main).not.toContain("const missingCaddy = !hasCommand('caddy')");
	});
});
