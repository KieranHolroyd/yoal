import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { caddyRestartDropIn } from '../../../scripts/systemd/caddy.ts';
import { formatHelperChecks, runHelperChecks, type HelperCheckDeps } from './check.ts';
import { loadHelperConfig } from './config.ts';

/** `yoal-helper check` (D445): read-only, one line per probe, exit 1 on any fail. */

const config = loadHelperConfig({});
const GiB = 1024 ** 3;

function deps(overrides: Partial<HelperCheckDeps> & { files?: Record<string, string>; modes?: Record<string, number>; caddyGroups?: string } = {}): HelperCheckDeps {
	const files: Record<string, string> = {
		'/etc/group': 'root:x:0:\nyoal:x:990:caddy\n',
		[`${config.unitDir}/caddy.service.d/yoal-restart.conf`]: caddyRestartDropIn(),
		'/proc/4242/status': `Name:\tcaddy\nGid:\t997\t997\t997\t997\nGroups:\t${overrides.caddyGroups ?? '997 990'}\n`,
		...overrides.files,
	};
	const commands: string[][] = [];
	return {
		config,
		uid: 0,
		run: async (argv) => {
			commands.push(argv);
			if (argv.includes('LoadState')) return { code: 0, stdout: argv.at(-1) === 'caddy.service' ? 'loaded\n' : 'not-found\n', stderr: '' };
			if (argv.includes('ActiveState')) return { code: 0, stdout: 'ActiveState=active\nMainPID=4242\n', stderr: '' };
			return { code: 1, stdout: '', stderr: '' };
		},
		statfs: async () => ({ freeBytes: 60 * GiB, totalBytes: 100 * GiB }),
		readFile: async (path) => files[path] ?? null,
		mode: async (path) => overrides.modes?.[path] ?? (files[path] !== undefined ? 0o600 : null),
		readdir: async (path) => (path === config.runtimeDir ? ['wld_db1', 'wld_app'] : []),
		exists: async (path) => path === '/var/lib/caddy/.local/share/caddy',
		...overrides,
	};
}

describe('yoal-helper check', () => {
	test('a healthy node passes every probe and never changes anything', async () => {
		const calls: string[][] = [];
		const base = deps();
		const report = await runHelperChecks({
			...base,
			run: async (argv) => {
				calls.push(argv);
				return base.run(argv);
			},
		});
		expect(report.checks.filter((check) => check.status !== 'pass')).toEqual([]);
		expect(report.ok).toBe(true);
		expect(report.checks.map((check) => check.id)).toEqual(['root', 'config', 'caddy.unit', 'caddy.restart-drop-in', 'caddy.groups', 'caddy.data-dir', 'disk', 'keepalived', 'pitr', 'faults']);
		// Only reads: systemctl show, never start/restart/reload.
		for (const argv of calls) expect(argv[1]).toBe('show');
	});

	test('a Caddy without the yoal group fails with the restart that fixes it', async () => {
		const report = await runHelperChecks(deps({ caddyGroups: '997' }));
		const groups = report.checks.find((check) => check.id === 'caddy.groups')!;
		expect(groups.status).toBe('fail');
		expect(groups.detail).toContain('990');
		expect(groups.fix).toBe('systemctl daemon-reload && systemctl restart caddy.service');
		expect(report.ok).toBe(false);
		expect(formatHelperChecks(report)).toContain('FAIL  caddy.groups');
	});

	test('a full disk fails, a missing drop-in and a non-root run warn', async () => {
		const report = await runHelperChecks(
			deps({
				uid: 1000,
				statfs: async () => ({ freeBytes: 3 * GiB, totalBytes: 100 * GiB }),
				files: { [`${config.unitDir}/caddy.service.d/yoal-restart.conf`]: undefined as never },
			}),
		);
		const byId = new Map(report.checks.map((check) => [check.id, check]));
		expect(byId.get('disk')!.status).toBe('fail');
		expect(byId.get('caddy.restart-drop-in')!.status).toBe('warn');
		expect(byId.get('root')!.status).toBe('warn');
	});

	test('keepalived configured but stopped fails; running reports who holds the VIP', async () => {
		// KeepalivedManager reads its config file itself, so this one is on disk.
		const dir = mkdtempSync(join(tmpdir(), 'yoal-check-'));
		const keepalivedConfig = join(dir, 'keepalived.conf');
		const vrrp = 'vrrp_instance YOAL {\n  interface eth1\n  virtual_ipaddress {\n    10.0.0.50/24 dev eth1\n  }\n}\n';
		writeFileSync(keepalivedConfig, vrrp);
		const stopped = await runHelperChecks(
			deps({
				keepalivedConfigPath: keepalivedConfig,
				files: { [keepalivedConfig]: vrrp },
				exists: async (path) => path === keepalivedConfig,
			}),
		);
		expect(stopped.checks.find((check) => check.id === 'keepalived')!.status).toBe('fail');
		const base = deps();
		const running = await runHelperChecks(
			deps({
				keepalivedConfigPath: keepalivedConfig,
				files: { [keepalivedConfig]: vrrp },
				exists: async (path) => path === keepalivedConfig,
				run: async (argv) => {
					if (argv.includes('is-active')) return { code: 0, stdout: 'active\n', stderr: '' };
					if (argv.includes('addr')) return { code: 0, stdout: '3: eth1    inet 10.0.0.50/24 scope global eth1\n', stderr: '' };
					return base.run(argv);
				},
			}),
		);
		const keepalived = running.checks.find((check) => check.id === 'keepalived')!;
		expect(keepalived.status).toBe('pass');
		expect(keepalived.detail).toContain('10.0.0.50 on eth1: held by this node');
		rmSync(dir, { recursive: true, force: true });
	});

	test('a PITR config readable by others, or without a stanza, fails', async () => {
		const conf = `${config.runtimeDir}/wld_db1/pgbackrest/pgbackrest.conf`;
		const ok = await runHelperChecks(deps({ files: { [conf]: '[db1]\npg1-path=/data/pgdata\n' } }));
		expect(ok.checks.find((check) => check.id === 'pitr')!.detail).toContain('1 PITR config parse');
		const open = await runHelperChecks(deps({ files: { [conf]: '[db1]\npg1-path=/data/pgdata\n' }, modes: { [conf]: 0o644 } }));
		const bad = open.checks.find((check) => check.id === 'pitr')!;
		expect(bad.status).toBe('fail');
		expect(bad.fix).toBe(`chmod 600 ${conf}`);
	});

	test('a config that does not load fails, and an extra probe from the fault build is included', async () => {
		const report = await runHelperChecks(
			deps({
				config: null,
				configError: 'YOAL_HELPER_STATE_DIR must be absolute',
				extra: async () => [{ id: 'faults', title: '1 fault active', status: 'warn', detail: 'abcd1234 (netem)' }],
			}),
		);
		expect(report.checks.find((check) => check.id === 'config')!.detail).toBe('YOAL_HELPER_STATE_DIR must be absolute');
		expect(report.checks.at(-1)!.title).toBe('1 fault active');
	});
});
