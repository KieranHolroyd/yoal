import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAIL_FILTER_CONFIG, renderMailFilterUnit } from './mail-filter.ts';
import { SystemdDriver } from './systemd.ts';

// The spam filter's container (docs/EMAIL.md §6.2, D539).

const roots: string[] = [];
const previous = process.env.YOAL_MAIL_FILTER_DIR;
afterEach(async () => {
	if (previous === undefined) delete process.env.YOAL_MAIL_FILTER_DIR;
	else process.env.YOAL_MAIL_FILTER_DIR = previous;
	await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

test('the unit is locked down, pinned by digest and publishes no port', () => {
	const unit = renderMailFilterUnit({ configDir: '/run/yoal-helper/yoal-mail-filter', socketDir: '/run/yoal/mail-filter', apparmorProfile: 'unconfined' });
	expect(unit).toMatch(/^Image=docker\.io\/rspamd\/rspamd:[\d.]+@sha256:[0-9a-f]{64}$/m);
	for (const line of ['UserNS=auto:size=65536', 'ReadOnly=true', 'DropCapability=all', 'NoNewPrivileges=true', 'PodmanArgs=--security-opt apparmor=unconfined']) expect(unit).toContain(`\n${line}\n`);
	expect(unit).toContain('Volume=/run/yoal/mail-filter:/run/rspamd:rw,Z,U\n');
	expect(unit).not.toContain('PublishPort');
	expect(unit).not.toContain('[Install]');
});

test('rspamd listens on the socket only, and sends no hashes of the mail anywhere', () => {
	expect(MAIL_FILTER_CONFIG['worker-normal.inc']).toContain('bind_socket = "/run/rspamd/scan.sock');
	expect(MAIL_FILTER_CONFIG['worker-controller.inc']).toContain('bind_socket = "127.0.0.1:');
	expect(MAIL_FILTER_CONFIG['worker-proxy.inc']).toContain('enabled = false;');
	expect(MAIL_FILTER_CONFIG['fuzzy_check.conf']).toContain('enabled = false;');
});

describe('the verbs', () => {
	async function fixture() {
		const root = await fs.mkdtemp(join(tmpdir(), 'yoal-mail-filter-'));
		roots.push(root);
		process.env.YOAL_MAIL_FILTER_DIR = join(root, 'socket');
		const calls: string[] = [];
		const driver = new SystemdDriver({
			chown: async () => {},
			runner: {
				run: async (argv: string[]) => {
					calls.push(argv.slice(1).join(' '));
					return { code: 0, stdout: '', stderr: '' };
				},
			},
			unitDir: join(root, 'units'),
			quadletDir: join(root, 'quadlet'),
			runtimeDir: join(root, 'run'),
			stateDir: join(root, 'state'),
			releaseDirs: [join(root, 'releases')],
			volumeRegistryFile: join(root, 'volumes.json'),
			bunPath: '/usr/local/bin/bun',
			socketMode: '0660',
			socketGroup: 'caddy',
		});
		return { root, calls, driver };
	}

	test('start writes everything once, restarts only on a change, and stop removes the unit', async () => {
		const { root, calls, driver } = await fixture();
		await driver.startMailFilter();
		expect(calls).toEqual(['daemon-reload', 'restart --no-block yoal-mail-filter.service']);
		expect((await fs.readdir(join(root, 'run/yoal-mail-filter'))).sort()).toEqual(Object.keys(MAIL_FILTER_CONFIG).sort());
		expect((await fs.readdir(join(root, 'quadlet'))).sort()).toEqual(['yoal-mail-filter.container', 'yoal-mail-filter.network']);
		expect((await fs.stat(join(root, 'socket'))).isDirectory()).toBe(true);

		calls.length = 0;
		await driver.startMailFilter();
		expect(calls).toEqual(['start --no-block yoal-mail-filter.service']);

		await fs.writeFile(join(root, 'run/yoal-mail-filter/logging.inc'), 'level = "debug";\n');
		calls.length = 0;
		await driver.startMailFilter();
		expect(calls).toEqual(['restart --no-block yoal-mail-filter.service']);

		calls.length = 0;
		await driver.stopMailFilter();
		await driver.stopMailFilter();
		expect(calls).toEqual(['stop yoal-mail-filter.service', 'daemon-reload', 'stop yoal-mail-filter.service']);
		expect(await fs.readdir(join(root, 'quadlet'))).toEqual(['yoal-mail-filter.network']);
	});
});
