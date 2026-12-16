import { describe, expect, test } from 'bun:test';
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
