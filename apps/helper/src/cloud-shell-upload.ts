import { posix } from 'node:path';
import { CLOUD_SHELL_HOME } from './cloud-shell.ts';
import { normalizeContainerPath } from './container-files.ts';
import { ValidationError } from './validate.ts';

/**
 * File upload into a person's own cloud shell (D468, docs/CLOUD-SHELL.md §6).
 *
 * The helper never writes into the home disk itself. It runs one fixed script inside the shell's
 * own container with `podman exec --interactive` as the image's user, the request's bytes on
 * stdin and the target path as an argument (never part of the script). The write therefore has
 * exactly the rights the person already has in their terminal: the container's user namespace,
 * its read-only root, its SELinux label and its disk. A symlink in the home disk can only lead
 * somewhere inside the same container, which the person can already write to.
 *
 * The script writes to a hidden temporary file next to the target and renames it into place only
 * when it received exactly the declared number of bytes, so a cancelled, truncated or oversized
 * upload never leaves a partial file behind.
 */

/** Largest upload, mirroring `cloudShellLimits.uploadBytes` in `@yoal/contracts`. */
export const CLOUD_SHELL_UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** An upload still running after this long is stopped. */
export const CLOUD_SHELL_UPLOAD_TIMEOUT_MS = 15 * 60_000;

export interface CloudShellUploadRequest {
	/** Absolute path of the file to write, inside `/home/yoal`. */
	path: string;
	sizeBytes: number;
	overwrite: boolean;
}

/** Exit codes the script uses for refusals the person can act on. */
export const UPLOAD_EXIT = { noDirectory: 65, isDirectory: 66, exists: 67, sizeMismatch: 68 } as const;

/**
 * Run as `sh -c <script> yoal-upload <path> <size> <overwrite>`. POSIX sh plus coreutils only,
 * so it also runs on a developer's machine for the tests.
 */
export const CLOUD_SHELL_UPLOAD_SCRIPT = [
	'set -eu',
	'target=$1; size=$2; overwrite=$3',
	'dir=${target%/*}; name=${target##*/}',
	'[ -n "$dir" ] || dir=/',
	`[ -d "$dir" ] || { echo "No such directory: $dir" >&2; exit ${UPLOAD_EXIT.noDirectory}; }`,
	`[ ! -d "$target" ] || { echo "$target is a directory" >&2; exit ${UPLOAD_EXIT.isDirectory}; }`,
	`if [ "$overwrite" != 1 ] && { [ -e "$target" ] || [ -L "$target" ]; }; then echo "$target already exists" >&2; exit ${UPLOAD_EXIT.exists}; fi`,
	'tmp="$dir/.$name.yoal-upload.$$"',
	'trap \'rm -f -- "$tmp"\' EXIT',
	"trap 'exit 143' HUP INT TERM",
	'umask 022',
	'set -C',
	'cat > "$tmp"',
	"got=$(wc -c < \"$tmp\" | tr -d ' ')",
	`[ "$got" = "$size" ] || { echo "Received $got of $size bytes" >&2; exit ${UPLOAD_EXIT.sizeMismatch}; }`,
	'mv -f -- "$tmp" "$target"',
].join('\n');

/** Validate the query of `POST /v1/containers/<csh_…>/files/upload`. */
export function parseCloudShellUploadRequest(params: URLSearchParams): CloudShellUploadRequest {
	const path = normalizeContainerPath(params.get('path') ?? '');
	if (!path.startsWith(`${CLOUD_SHELL_HOME}/`))
		throw new ValidationError(`path must be a file inside ${CLOUD_SHELL_HOME}`);
	const name = posix.basename(path);
	if (name === '' || name === '.' || name === '..' || Buffer.byteLength(name) > 255)
		throw new ValidationError('path must end in a file name of at most 255 bytes');
	// Control characters in a name only confuse terminals; nothing legitimate needs them.
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f]/.test(path)) throw new ValidationError('path must not contain control characters');
	const rawSize = params.get('size');
	const sizeBytes = rawSize === null || !/^\d{1,12}$/.test(rawSize) ? Number.NaN : Number(rawSize);
	if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
		throw new ValidationError('size must be the file size in bytes');
	if (sizeBytes > CLOUD_SHELL_UPLOAD_MAX_BYTES)
		throw new UploadError(`Files of up to ${CLOUD_SHELL_UPLOAD_MAX_BYTES / 1024 / 1024} MiB can be uploaded.`, 413);
	const overwrite = params.get('overwrite');
	if (overwrite !== null && overwrite !== '0' && overwrite !== '1') throw new ValidationError('overwrite must be 0 or 1');
	return { path, sizeBytes, overwrite: overwrite === '1' };
}

/** The fixed argv: no shell on the host, the script runs inside the container as its user. */
export function cloudShellUploadArgv(podmanPath: string, container: string, request: CloudShellUploadRequest): string[] {
	return [
		podmanPath,
		'exec',
		'--interactive',
		container,
		'/bin/sh',
		'-c',
		CLOUD_SHELL_UPLOAD_SCRIPT,
		'yoal-upload',
		request.path,
		String(request.sizeBytes),
		request.overwrite ? '1' : '0',
	];
}

export class UploadError extends Error {
	constructor(
		message: string,
		readonly status: 400 | 404 | 409 | 413 | 500 | 507,
	) {
		super(message);
	}
}

/** A process with a writable stdin; `Bun.spawn` in production, injectable for tests. */
export interface PipedProcess {
	write(data: Uint8Array): Promise<void>;
	end(): Promise<void>;
	kill(): void;
	readonly exited: Promise<number>;
	stderr(): Promise<string>;
}

export type SpawnPiped = (argv: string[], env: Record<string, string>) => PipedProcess;

export const bunSpawnPiped: SpawnPiped = (argv, env) => {
	const child = Bun.spawn(argv, { env, stdin: 'pipe', stdout: 'ignore', stderr: 'pipe' });
	return {
		write: async (data) => {
			child.stdin.write(data);
			await child.stdin.flush();
		},
		end: async () => {
			await child.stdin.end();
		},
		kill: () => {
			try {
				child.kill('SIGKILL');
			} catch {
				// Already gone.
			}
		},
		exited: child.exited,
		stderr: () => new Response(child.stderr).text(),
	};
};

/**
 * Feed `body` to the script and map its exit. Never more than one byte past the declared size
 * reaches it, and a body that is longer or shorter than declared makes the script throw the
 * file away.
 */
export async function runCloudShellUpload(
	spawn: SpawnPiped,
	argv: string[],
	request: CloudShellUploadRequest,
	body: ReadableStream<Uint8Array> | null,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ path: string; sizeBytes: number }> {
	const child = spawn(argv, { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' });
	const timer = setTimeout(() => child.kill(), options.timeoutMs ?? CLOUD_SHELL_UPLOAD_TIMEOUT_MS);
	const stderrText = child.stderr().catch(() => '');
	let received = 0;
	let overflow = false;
	try {
		if (body) {
			const reader = body.getReader();
			try {
				for (;;) {
					if (options.signal?.aborted) break;
					const { done, value } = await reader.read();
					if (done) break;
					if (!value || value.length === 0) continue;
					received += value.length;
					if (received > request.sizeBytes) {
						// The in-bounds remainder of this chunk plus one byte: enough to make the size check fail, then stop reading.
						const inBounds = request.sizeBytes - (received - value.length);
						await child.write(value.subarray(0, Math.min(value.length, inBounds + 1)));
						overflow = true;
						break;
					}
					await child.write(value);
				}
			} catch {
				// The client went away: closing stdin below makes the script discard the file.
			} finally {
				reader.releaseLock();
			}
		}
		await child.end().catch(() => undefined);
		const code = await child.exited;
		const detail = (await stderrText).trim().split('\n').slice(-3).join(' ').slice(0, 300);
		if (overflow) throw new UploadError('The upload was larger than its declared size.', 400);
		if (code === 0) return { path: request.path, sizeBytes: received };
		if (code === UPLOAD_EXIT.noDirectory) throw new UploadError(detail || 'The folder does not exist.', 404);
		if (code === UPLOAD_EXIT.isDirectory || code === UPLOAD_EXIT.exists)
			throw new UploadError(detail || 'Something already has that name.', 409);
		if (code === UPLOAD_EXIT.sizeMismatch)
			throw new UploadError(`The upload ended early (${received} of ${request.sizeBytes} bytes); nothing was written.`, 400);
		if (/no space left/i.test(detail))
			throw new UploadError('Your home disk is full. Delete some files or choose a bigger disk in the cloud shell settings.', 507);
		throw new UploadError(detail ? `The upload failed: ${detail}` : `The upload failed (exit ${code}).`, 500);
	} finally {
		clearTimeout(timer);
	}
}
