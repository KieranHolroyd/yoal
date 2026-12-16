import { describe, expect, test } from 'bun:test';
import { parseWireguardState } from './wireguard.ts';

const key = `${'A'.repeat(43)}=`;

function state(overrides: Record<string, unknown> = {}) {
	return {
		mode: 'yoal',
		address: '10.99.0.1',
		cidr: '10.99.0.0/16',
		mtu: 1420,
		listenPort: 51820,
		peers: [{ publicKey: key, endpoint: '1.2.3.4:51820', allowedIps: ['10.99.0.2/32'], persistentKeepalive: 25 }],
		routes: [],
		machineSubnet: null,
		...overrides,
	};
}

describe('parseWireguardState endpoint and cidr validation', () => {
	test('accepts host:port, hostname and bracketed IPv6 endpoints', () => {
		for (const endpoint of ['1.2.3.4:51820', 'peer.example.com:1', '[2001:db8::1]:51820', null]) {
			const parsed = parseWireguardState(state({ peers: [{ ...state().peers[0], endpoint }] }));
			expect(parsed.peers[0]?.endpoint).toBe(endpoint);
		}
	});

	test('rejects an endpoint that would inject a config line', () => {
		const endpoint = '1.2.3.4:51820\n[Peer]\nPublicKey = ' + key + '\nAllowedIPs = 0.0.0.0/0';
		expect(() => parseWireguardState(state({ peers: [{ ...state().peers[0], endpoint }] }))).toThrow('invalid endpoint');
	});

	test('rejects endpoints without a valid port or with whitespace', () => {
		for (const endpoint of ['1.2.3.4', '1.2.3.4:0', '1.2.3.4:65536', '1.2.3.4: 51820', 'a b:51820', '1.2.3.4:51820 ']) {
			expect(() => parseWireguardState(state({ peers: [{ ...state().peers[0], endpoint }] }))).toThrow('invalid endpoint');
		}
	});

	test('rejects a cidr with a newline or out-of-range octet or prefix', () => {
		for (const cidr of ['10.99.0.0/16\nAllowedIPs = 0.0.0.0/0', '10.99.0.0/33', '10.99.0.256/16', '10.99.0.0', '10.99.0.0/16 ']) {
			expect(() => parseWireguardState(state({ cidr }))).toThrow('invalid overlay CIDR');
		}
	});

	test('accepts a well-formed cidr and a null cidr', () => {
		expect(parseWireguardState(state({ cidr: '10.0.0.0/8' })).cidr).toBe('10.0.0.0/8');
		expect(parseWireguardState(state({ cidr: null })).cidr).toBeNull();
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CommandResult, WireguardManager } from './wireguard';

async function tempDir(): Promise<string> {
	return fs.mkdtemp(join(tmpdir(), 'wg-keygen-'));
}

function recordingRunner() {
	const calls: string[][] = [];
	const runner = async (argv: string[]): Promise<CommandResult> => {
		calls.push(argv);
		if (argv[1] === 'genkey') return { code: 0, stdout: 'GENERATED-PRIVATE\n', stderr: '' };
		if (argv[1] === 'pubkey') return { code: 0, stdout: 'PUBLIC\n', stderr: '' };
		return { code: 0, stdout: '', stderr: '' };
	};
	return { calls, runner };
}

describe('WireguardManager.keygen', () => {
	test('a read error other than ENOENT rethrows and does not generate a new key', async () => {
		const dir = await tempDir();
		// A directory at the key path makes readFile fail with EISDIR, which is not "no key yet".
		const privateKeyPath = join(dir, 'wg0.key');
		await fs.mkdir(privateKeyPath);
		const { calls, runner } = recordingRunner();
		const manager = new WireguardManager({ paths: { dir, privateKeyPath }, runner });

		await expect(manager.keygen()).rejects.toMatchObject({ code: 'EISDIR' });
		expect(calls.some((argv) => argv[1] === 'genkey')).toBe(false);
	});

	test('a missing key file generates and stores a new key', async () => {
		const dir = await tempDir();
		const privateKeyPath = join(dir, 'wg0.key');
		const { calls, runner } = recordingRunner();
		const manager = new WireguardManager({ paths: { dir, privateKeyPath }, runner });

		expect(await manager.keygen()).toEqual({ publicKey: 'PUBLIC' });
		expect(calls.some((argv) => argv[1] === 'genkey')).toBe(true);
		expect(await fs.readFile(privateKeyPath, 'utf8')).toBe('GENERATED-PRIVATE\n');
	});

	test('an existing key file is reused without calling genkey', async () => {
		const dir = await tempDir();
		const privateKeyPath = join(dir, 'wg0.key');
		await fs.writeFile(privateKeyPath, 'EXISTING-PRIVATE\n');
		const { calls, runner } = recordingRunner();
		const manager = new WireguardManager({ paths: { dir, privateKeyPath }, runner });

		expect(await manager.keygen()).toEqual({ publicKey: 'PUBLIC' });
		expect(calls.some((argv) => argv[1] === 'genkey')).toBe(false);
		expect(await fs.readFile(privateKeyPath, 'utf8')).toBe('EXISTING-PRIVATE\n');
	});
});
