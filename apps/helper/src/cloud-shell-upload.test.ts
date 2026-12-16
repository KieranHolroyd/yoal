import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	bunSpawnPiped,
	CLOUD_SHELL_UPLOAD_MAX_BYTES,
	cloudShellUploadArgv,
	parseCloudShellUploadRequest,
	runCloudShellUpload,
	UploadError,
	type CloudShellUploadRequest,
	type SpawnPiped,
} from './cloud-shell-upload.ts';
import { ValidationError } from './validate.ts';

let home: string;

beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), 'yoal-csh-upload-')));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** Runs the real script with the local `/bin/sh`, dropping the `podman exec … <container>` prefix. */
const localSpawn: SpawnPiped = (argv, env) => {
	expect(argv.slice(0, 4)).toEqual(['/usr/bin/podman', 'exec', '--interactive', 'yoal-workload-csh_test']);
	return bunSpawnPiped(argv.slice(4), env);
};

function stream(...chunks: string[]): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
			controller.close();
		},
	});
}

function upload(request: CloudShellUploadRequest, body: ReadableStream<Uint8Array> | null) {
	return runCloudShellUpload(localSpawn, cloudShellUploadArgv('/usr/bin/podman', 'yoal-workload-csh_test', request), request, body);
}

async function refusal(promise: Promise<unknown>): Promise<UploadError> {
	try {
		await promise;
	} catch (error) {
		expect(error).toBeInstanceOf(UploadError);
		return error as UploadError;
	}
	throw new Error('expected a refusal');
}

describe('parseCloudShellUploadRequest', () => {
	const parse = (query: Record<string, string>) => parseCloudShellUploadRequest(new URLSearchParams(query));

	test('accepts a file inside the home disk', () => {
		expect(parse({ path: '/home/yoal/src/app.ts', size: '12' })).toEqual({
			path: '/home/yoal/src/app.ts',
			sizeBytes: 12,
			overwrite: false,
		});
		expect(parse({ path: '/home/yoal/a', size: '0', overwrite: '1' }).overwrite).toBe(true);
	});

	test('keeps the path inside /home/yoal, however it is spelled', () => {
		for (const path of ['/etc/passwd', '/home/yoal', '/home/yoal/', '/home/yoal/../root/x', '/home/yoalx/y', 'home/yoal/x', '/home/yoal/a\nb'])
			expect(() => parse({ path, size: '1' })).toThrow(ValidationError);
		// `..` collapses before the check, so this is /home/yoal/b.
		expect(parse({ path: '/home/yoal/a/../b', size: '1' }).path).toBe('/home/yoal/b');
	});

	test('needs a size and caps it', () => {
		expect(() => parse({ path: '/home/yoal/a' })).toThrow(ValidationError);
		expect(() => parse({ path: '/home/yoal/a', size: '-1' })).toThrow(ValidationError);
		expect(() => parse({ path: '/home/yoal/a', size: '1.5' })).toThrow(ValidationError);
		expect(() => parse({ path: '/home/yoal/a', size: String(CLOUD_SHELL_UPLOAD_MAX_BYTES + 1) })).toThrow(UploadError);
		expect(() => parse({ path: '/home/yoal/a', size: '1', overwrite: 'yes' })).toThrow(ValidationError);
	});
});

describe('runCloudShellUpload (the real script, run locally)', () => {
	test('writes the file and leaves no temporary file behind', async () => {
		const path = join(home, 'notes.txt');
		expect(await upload({ path, sizeBytes: 11, overwrite: false }, stream('hello ', 'world'))).toEqual({ path, sizeBytes: 11 });
		expect(readFileSync(path, 'utf8')).toBe('hello world');
		expect(readdirSync(home)).toEqual(['notes.txt']);
	});

	test('an empty file is fine', async () => {
		const path = join(home, 'empty');
		await upload({ path, sizeBytes: 0, overwrite: false }, null);
		expect(readFileSync(path, 'utf8')).toBe('');
	});

	test('refuses to replace a file unless asked, then replaces it', async () => {
		const path = join(home, 'a.txt');
		writeFileSync(path, 'old');
		const error = await refusal(upload({ path, sizeBytes: 3, overwrite: false }, stream('new')));
		expect(error.status).toBe(409);
		expect(readFileSync(path, 'utf8')).toBe('old');
		await upload({ path, sizeBytes: 3, overwrite: true }, stream('new'));
		expect(readFileSync(path, 'utf8')).toBe('new');
	});

	test('never writes over a directory, even with overwrite', async () => {
		mkdirSync(join(home, 'dir'));
		const error = await refusal(upload({ path: join(home, 'dir'), sizeBytes: 1, overwrite: true }, stream('x')));
		expect(error.status).toBe(409);
		expect(readdirSync(join(home, 'dir'))).toEqual([]);
	});

	test('a missing folder is a 404, not a new folder', async () => {
		const error = await refusal(upload({ path: join(home, 'missing/x'), sizeBytes: 1, overwrite: false }, stream('x')));
		expect(error.status).toBe(404);
		expect(existsSync(join(home, 'missing'))).toBe(false);
	});

	test('a short body keeps nothing', async () => {
		const path = join(home, 'short');
		const error = await refusal(upload({ path, sizeBytes: 10, overwrite: false }, stream('abc')));
		expect(error.status).toBe(400);
		expect(readdirSync(home)).toEqual([]);
	});

	test('a body longer than declared keeps nothing, even when the extra bytes arrive in their own chunk', async () => {
		const path = join(home, 'long');
		const error = await refusal(upload({ path, sizeBytes: 3, overwrite: false }, stream('abc', 'd')));
		expect(error.status).toBe(400);
		expect(readdirSync(home)).toEqual([]);
	});

	test('an overflowing chunk never lets the script see exactly the declared size', async () => {
		// 2 bytes in, then a 3-byte chunk: the excess is 1, but only 2 of the chunk's bytes are in bounds.
		// Writing excess+1 bytes would give the script exactly 4 bytes, so it would commit the file.
		const path = join(home, 'overflow');
		const error = await refusal(upload({ path, sizeBytes: 4, overwrite: false }, stream('ab', 'cde')));
		expect(error.status).toBe(400);
		expect(readdirSync(home)).toEqual([]);
	});

	test('a body that fails part-way keeps nothing', async () => {
		const path = join(home, 'cut');
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('abc'));
				controller.error(new Error('client went away'));
			},
		});
		const error = await refusal(upload({ path, sizeBytes: 6, overwrite: false }, body));
		expect(error.status).toBe(400);
		expect(readdirSync(home)).toEqual([]);
	});

	test('the path is an argument, never part of the script', () => {
		const argv = cloudShellUploadArgv('/usr/bin/podman', 'yoal-workload-csh_x', {
			path: '/home/yoal/$(rm -rf ~);x',
			sizeBytes: 1,
			overwrite: false,
		});
		expect(argv[6]).not.toContain('rm -rf');
		expect(argv.slice(-3)).toEqual(['/home/yoal/$(rm -rf ~);x', '1', '0']);
	});
});
