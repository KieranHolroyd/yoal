import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { promises as fs, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signManifest } from '../../../scripts/update-self/signing.ts';
import {
	NodeUpdateError,
	NodeUpdater,
	renderGuardArgv,
	renderGuardScript,
	shellQuote,
} from './node-update.ts';

const REPO = 'owner/yoal';
const COMMIT = 'a'.repeat(40);
const keys = generateKeyPairSync('ed25519');
const privatePem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const trusted = (): Map<string, KeyObject> =>
	new Map([['test', createPublicKey(keys.publicKey.export({ type: 'spki', format: 'pem' }))]]);

let root: string;
let files: Map<string, Uint8Array>;
let restarts: number;
/** Commands the guard ran (systemd-run, systemctl), with the binaries as they were at that moment. */
let commands: Array<{ argv: string[]; agentAtTheTime: string }>;
let systemdRunFails: boolean;

function paths() {
	return {
		agentBinary: join(root, 'opt/yoal/current/agent/yoal-agent'),
		helperBinary: join(root, 'opt/yoal/helper/yoal-helper'),
		releaseLink: join(root, 'opt/yoal/current'),
		workDir: join(root, 'var/lib/yoal-helper/node-update'),
	};
}

/** Build a node bundle with `members`, sign a manifest for it and serve both from the fake GitHub. */
function publish(input: {
	version?: string;
	members?: Record<string, string>;
	signWith?: string;
	tamper?: boolean;
	noNodeArtifacts?: boolean;
	manifestVersion?: string;
} = {}) {
	const version = input.version ?? '0.8.0';
	const members = input.members ?? { 'yoal-agent': `agent ${version}`, 'yoal-helper': `helper ${version}` };
	const src = mkdtempSync(join(tmpdir(), 'yoal-node-src-'));
	for (const [name, body] of Object.entries(members)) writeFileSync(join(src, name), body);
	const file = `yoal-node-${version}-linux-amd64.tar.gz`;
	const archive = join(src, file);
	execFileSync('tar', ['-czf', archive, '-C', src, ...Object.keys(members)]);
	const bytes = readFileSync(archive);
	const manifest = {
		schema: 1,
		version: input.manifestVersion ?? version,
		commit: COMMIT,
		repo: REPO,
		channel: 'stable',
		createdAt: '2026-11-06T00:00:00.000Z',
		updaterVersion: null,
		minUpdater: null,
		hookProtocol: 1,
		artifacts: {},
		...(input.noNodeArtifacts
			? {}
			: {
					nodeArtifacts: {
						'linux-amd64': {
							file,
							sha256: input.tamper ? '0'.repeat(64) : createHash('sha256').update(bytes).digest('hex'),
							size: bytes.length,
						},
					},
				}),
	};
	const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
	const base = `https://github.com/${REPO}/releases/download/v${version}`;
	files.set(`${base}/manifest.json`, manifestBytes);
	files.set(`${base}/manifest.json.sig`, new TextEncoder().encode(signManifest(manifestBytes, input.signWith ?? privatePem)));
	files.set(`${base}/${file}`, new Uint8Array(bytes));
}

function updater(currentVersion = '0.7.15') {
	return new NodeUpdater({
		paths: paths(),
		currentVersion,
		trustedKeys: trusted,
		platform: () => 'linux-amd64',
		scheduleRestart: () => void (restarts += 1),
		systemctlPath: '/usr/bin/systemctl',
		now: () => 1_000_000,
		exec: async (argv) => {
			commands.push({ argv, agentAtTheTime: readFileSync(paths().agentBinary, 'utf8') });
			if (argv[0] === '/usr/bin/systemd-run' && systemdRunFails)
				return { code: 1, stdout: '', stderr: 'Failed to connect to bus: No such file or directory' };
			return { code: 0, stdout: '', stderr: '' };
		},
		fetch: (async (url: string | URL | Request) => {
			const body = files.get(String(url));
			return body ? new Response(body) : new Response('not found', { status: 404 });
		}) as typeof fetch,
	});
}

const read = (path: string) => readFileSync(path, 'utf8');

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), 'yoal-node-update-'));
	files = new Map();
	restarts = 0;
	commands = [];
	systemdRunFails = false;
	const { agentBinary, helperBinary } = paths();
	await fs.mkdir(join(agentBinary, '..'), { recursive: true });
	await fs.mkdir(join(helperBinary, '..'), { recursive: true });
	writeFileSync(agentBinary, 'agent old');
	writeFileSync(helperBinary, 'helper old');
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

describe('node update (D99)', () => {
	test('a manifest signed by an unknown key changes nothing', async () => {
		publish({ signWith: generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() });
		await expect(updater().update({ version: '0.8.0', repo: REPO })).rejects.toThrow(/not trusted/);
		expect(read(paths().agentBinary)).toBe('agent old');
		expect(restarts).toBe(0);
	});

	test('a bundle that does not match its signed checksum is never unpacked', async () => {
		publish({ tamper: true });
		await expect(updater().update({ version: '0.8.0', repo: REPO })).rejects.toThrow(/signed checksum/);
		expect(read(paths().agentBinary)).toBe('agent old');
		expect(read(paths().helperBinary)).toBe('helper old');
	});

	test('a bundle with anything besides the two binaries is refused', async () => {
		publish({ members: { 'yoal-agent': 'a', 'yoal-helper': 'h', 'evil.sh': 'x' } });
		await expect(updater().update({ version: '0.8.0', repo: REPO })).rejects.toThrow(/must contain exactly/);
		expect(read(paths().agentBinary)).toBe('agent old');
	});

	test('refuses a downgrade, a mislabelled manifest and a release without node bundles', async () => {
		publish({ version: '0.7.0' });
		await expect(updater().update({ version: '0.7.0', repo: REPO })).rejects.toThrow(/downgrade/);
		publish({ version: '0.8.1', manifestVersion: '0.9.0' });
		await expect(updater().update({ version: '0.8.1', repo: REPO })).rejects.toThrow(/mislabelled/);
		publish({ version: '0.8.2', noNodeArtifacts: true });
		await expect(updater().update({ version: '0.8.2', repo: REPO })).rejects.toThrow(/predates node updates/);
		await expect(updater().update({ version: '0.9.9', repo: REPO })).rejects.toThrow(/no signed manifest/);
		expect(read(paths().agentBinary)).toBe('agent old');
	});
});

describe('node update rollback guard', () => {
	test('quotes every path for the shell and refuses what systemd would expand', () => {
		const input = {
			version: '0.8.0',
			previous: '0.7.15',
			agentBinary: "/opt/it's/yoal-agent",
			helperBinary: '/opt/yoal/helper/yoal-helper',
			confirmedPath: '/var/lib/yoal-helper/node-update-confirmed',
			guardPath: '/var/lib/yoal-helper/node-update-guard.json',
			rollbackPath: '/var/lib/yoal-helper/node-update-rollback.json',
			systemctlPath: '/usr/bin/systemctl',
			guardSeconds: 600,
		};
		const script = renderGuardScript(input);
		expect(shellQuote("it's")).toBe(`'it'\\''s'`);
		expect(script).toContain(`mv -f '/opt/it'\\''s/yoal-agent.rollback' '/opt/it'\\''s/yoal-agent'`);
		expect(script).not.toContain('$');
		expect(script.split('\n')[0]).toBe(`grep -qxF '0.8.0' '/var/lib/yoal-helper/node-update-confirmed' 2>/dev/null && exit 0`);
		expect(script).toContain(`'/usr/bin/systemctl' --no-block restart yoal-agent.service yoal-helper.service`);
		expect(script).toContain(`'/usr/bin/systemctl' --no-block try-restart yoal-builder.service yoal-studio.service yoal-mail.service yoal-identity.service yoal-ai-gateway.service`);
		expect(() => renderGuardScript({ ...input, agentBinary: '/opt/$HOME/yoal-agent' })).toThrow(NodeUpdateError);
		expect(() => renderGuardScript({ ...input, rollbackPath: '/var/lib/%n' })).toThrow(NodeUpdateError);
		expect(() => renderGuardScript({ ...input, version: '0.8.0; rm -rf /' })).toThrow(NodeUpdateError);
		expect(renderGuardArgv('/usr/bin/systemd-run', 30, 'true').slice(-3)).toEqual(['/bin/sh', '-c', 'true']);
	});

	/** Run the real script under /bin/sh with a fake systemctl, as the timer would. */
	function runGuard(confirmed?: string) {
		const dir = join(root, "state with 'quote");
		execFileSync('mkdir', ['-p', dir]);
		const log = join(root, 'systemctl.log');
		const systemctl = join(root, 'fake-systemctl');
		writeFileSync(systemctl, `#!/bin/sh\necho "$@" >> '${log}'\n`, { mode: 0o755 });
		const { agentBinary, helperBinary } = paths();
		writeFileSync(agentBinary, 'agent new');
		writeFileSync(`${agentBinary}.previous`, 'agent old');
		writeFileSync(helperBinary, 'helper new');
		writeFileSync(`${helperBinary}.previous`, 'helper old');
		const files = { confirmedPath: join(dir, 'confirmed'), guardPath: join(dir, 'guard.json'), rollbackPath: join(dir, 'rollback.json') };
		writeFileSync(files.guardPath, '{}');
		if (confirmed) writeFileSync(files.confirmedPath, `${confirmed}\n`);
		const script = renderGuardScript({
			version: '0.8.0',
			previous: '0.7.15',
			agentBinary,
			helperBinary,
			...files,
			systemctlPath: systemctl,
			guardSeconds: 600,
		});
		execFileSync('/bin/sh', ['-c', script]);
		return { files, log };
	}

	test('the guard script restores the previous pair, records the rollback and restarts', async () => {
		const { files, log } = runGuard();
		expect(read(paths().agentBinary)).toBe('agent old');
		expect(read(paths().helperBinary)).toBe('helper old');
		expect(read(`${paths().agentBinary}.previous`)).toBe('agent old');
		expect((await fs.stat(paths().agentBinary)).mode & 0o777).toBe(0o755);
		const marker = JSON.parse(read(files.rollbackPath));
		expect(marker).toMatchObject({ from: '0.8.0', to: '0.7.15', afterSeconds: 600 });
		expect(typeof marker.rolledBackAt).toBe('string');
		await expect(fs.stat(files.guardPath)).rejects.toThrow();
		expect(read(log).trim().split('\n')).toEqual([
			'--no-block try-restart yoal-builder.service yoal-studio.service yoal-mail.service yoal-identity.service yoal-ai-gateway.service',
			'--no-block restart yoal-agent.service yoal-helper.service',
		]);
	});
});
