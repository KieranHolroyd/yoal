import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KubernetesOps } from './kubernetes.ts';
import { writeStreamToFile } from './stream-file.ts';
import { SystemdDriver } from './systemd.ts';

const directories: string[] = [];
async function scratch(): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-stream-file-'));
	directories.push(dir);
	return dir;
}
afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/**
 * Post `chunks` through a real unix socket with a pause between them, as the agent does while it
 * downloads a backup. The pause is what made `Bun.write(path, new Response(body))` hang.
 */
async function postLate(chunks: Uint8Array[], receive: (body: ReadableStream<Uint8Array>) => Promise<unknown>): Promise<string> {
	const socket = join(await scratch(), 's');
	const server = Bun.serve({
		unix: socket,
		async fetch(request) {
			try {
				await receive(request.body!);
				return new Response('ok');
			} catch (error) {
				return new Response(String(error), { status: 500 });
			}
		},
	});
	const body = new ReadableStream<Uint8Array>({
		async start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
				await Bun.sleep(40);
			}
			controller.close();
		},
	});
	try {
		const init = { method: 'POST', unix: socket, body, duplex: 'half', signal: AbortSignal.timeout(3_000) };
		return await (await fetch('http://localhost/', init as unknown as RequestInit)).text();
	} finally {
		await server.stop(true);
	}
}

const bytes = (text: string) => new TextEncoder().encode(text);

describe('writeStreamToFile', () => {
	test('writes a body that arrives late, as a 0600 file', async () => {
		const path = join(await scratch(), 'body');
		const big = new Uint8Array(400_000).fill(7);
		let size = 0;
		expect(await postLate([bytes('a'), big, bytes('z')], async (body) => (size = await writeStreamToFile(path, body)))).toBe('ok');
		expect(size).toBe(400_002);
		expect(Buffer.compare(await fs.readFile(path), Buffer.concat([bytes('a'), big, bytes('z')]))).toBe(0);
		expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
	});

	test('replaces a leftover symlink instead of writing through it', async () => {
		const dir = await scratch();
		await fs.writeFile(join(dir, 'outside'), 'keep');
		await fs.symlink(join(dir, 'outside'), join(dir, 'body'));
		await writeStreamToFile(join(dir, 'body'), new Response('new').body!);
		expect(await fs.readFile(join(dir, 'outside'), 'utf8')).toBe('keep');
		expect(await fs.readFile(join(dir, 'body'), 'utf8')).toBe('new');
	});

	test('a body that fails part-way leaves no file', async () => {
		const path = join(await scratch(), 'body');
		let pulls = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (pulls++ === 0) controller.enqueue(bytes('half'));
				else controller.error(new Error('connection lost'));
			},
		});
		await expect(writeStreamToFile(path, body)).rejects.toThrow('connection lost');
		expect(await fs.exists(path)).toBe(false);
	});
});

describe('restores whose body arrives late', () => {
	test('Redis: the snapshot becomes the AOF base and the server restarts', async () => {
		const root = await scratch();
		const id = 'db_0123456789abcdef0123456789abcdef';
		const data = join(root, 'state', id);
		await fs.mkdir(data, { recursive: true });
		await fs.mkdir(join(root, 'run', id), { recursive: true });
		await fs.writeFile(join(root, 'run', id, 'env'), 'YOAL_DB_ENGINE=redis\nREDIS_USER=shop\nREDIS_PASSWORD=test_password_0123456789\n');
		const calls: string[] = [];
		const driver = new SystemdDriver({
			chown: async () => {},
			runner: {
				async run(argv) {
					calls.push(argv.includes('PING') ? 'ping' : argv.some((arg) => arg.endsWith('-check-rdb')) ? 'check' : argv[1]!);
					return { code: 0, stdout: argv.includes('PING') ? 'PONG\n' : '', stderr: '' };
				},
			},
			unitDir: join(root, 'units'),
			quadletDir: join(root, 'quadlet'),
			runtimeDir: join(root, 'run'),
			stateDir: join(root, 'state'),
			releaseDirs: [root],
			volumeRegistryFile: join(root, 'volumes.json'),
			bunPath: '/usr/local/bin/bun',
			socketMode: '0660',
			socketGroup: 'caddy',
		});
		expect(await postLate([bytes('REDIS'), bytes('0012')], (body) => driver.restoreDatabase(id, body))).toBe('ok');
		expect(calls).toEqual(['check', 'stop', 'start', 'ping']);
		expect(await fs.readFile(join(data, 'appendonlydir', 'appendonly.aof.1.base.rdb'), 'utf8')).toBe('REDIS0012');
		expect(await fs.readdir(join(data, 'yoal-dumps'))).toEqual([]);
	});

	test('Kubernetes: the archive is whole when tar runs, and removed after', async () => {
		const root = await scratch();
		let seen = '';
		const ops = new KubernetesOps({
			podmanPath: '/usr/bin/podman',
			resolveDataDir: async () => root,
			runner: {
				async run(argv: string[]) {
					if (argv[0] !== 'tar') return { code: 1, stdout: '', stderr: '' };
					seen = await fs.readFile(argv[2]!, 'utf8');
					return { code: 0, stdout: '', stderr: '' };
				},
			},
		} as unknown as ConstructorParameters<typeof KubernetesOps>[0]);
		expect(await postLate([bytes('first '), bytes('second')], (body) => ops.restore('km_0123456789abcdef', body))).toBe('ok');
		expect(seen).toBe('first second');
		expect(await fs.readdir(root)).toEqual(['k3s']);
	});
});
