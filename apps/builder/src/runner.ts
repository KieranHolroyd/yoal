import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import type { BuildJob, BuildLogChunk } from '@yoal/contracts';
import type { BuilderConfig } from './config.ts';
import type { ControlClient } from './client.ts';
import {
	BuildValidationError,
	directRunArgs,
	redactSecret,
	safeRelativeDir,
	systemdRunArgs,
	unitName,
	validateBuildCommand,
	type SystemdBindMount,
} from './command.ts';
import { BuildCacheManager, detectPackageManager, resolveEffectiveTrust, type PreparedCache } from './cache.ts';
import { capture, cloneRef, commitInfo, withCloneToken } from './pipeline/git.ts';
import { jobBuildEnv } from './job-env.ts';
import { zipDirectory } from './zip.ts';

type StreamName = 'stdout' | 'stderr';

export class BuildFailure extends Error {
	constructor(
		message: string,
		readonly exitCode: number | null,
	) {
		super(message);
		this.name = 'BuildFailure';
	}
}

export async function pumpLines(
	stream: ReadableStream<Uint8Array> | number | undefined,
	name: StreamName,
	onLine: (stream: StreamName, line: string) => void,
): Promise<void> {
	if (!stream || typeof stream === 'number') return;
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	const emit = (line: string) => onLine(name, line.slice(0, 16_384));
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let index = buffer.indexOf('\n');
			while (index >= 0) {
				emit(buffer.slice(0, index).replace(/\r$/, ''));
				buffer = buffer.slice(index + 1);
				index = buffer.indexOf('\n');
			}
			// A single pathological line must not grow without bound.
			while (buffer.length > 16_384) {
				emit(buffer.slice(0, 16_384));
				buffer = buffer.slice(16_384);
			}
		}
		buffer += decoder.decode();
		// The tail may still be oversized at EOF; emit it in the same bounded pieces.
		while (buffer.length > 16_384) {
			emit(buffer.slice(0, 16_384));
			buffer = buffer.slice(16_384);
		}
		if (buffer) emit(buffer.replace(/\r$/, ''));
	} finally {
		reader.releaseLock();
	}
}

async function runLogged(
	argv: string[],
	options: {
		cwd: string;
		env: Record<string, string | undefined>;
		timeoutMs: number;
		onLine: (stream: StreamName, line: string) => void;
	},
): Promise<{ code: number; timedOut: boolean }> {
	const proc = Bun.spawn(argv, {
		cwd: options.cwd,
		env: { ...process.env, ...options.env },
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		try {
			proc.kill('SIGKILL');
		} catch {
			/* already gone */
		}
	}, options.timeoutMs);
	try {
		const pumps = [
			pumpLines(proc.stdout, 'stdout', options.onLine),
			pumpLines(proc.stderr, 'stderr', options.onLine),
		];
		const code = await proc.exited;
		await Promise.all(pumps);
		return { code, timedOut };
	} finally {
		clearTimeout(timer);
	}
}

/** Batches lines so the control plane sees a build log without one request per line. */
class LogPump {
	private readonly pending: Record<StreamName, string[]> = { stdout: [], stderr: [] };
	private chain: Promise<void> = Promise.resolve();
	private readonly timer: ReturnType<typeof setInterval>;

	constructor(
		private readonly buildId: string,
		private readonly client: ControlClient,
	) {
		this.timer = setInterval(() => void this.flush(), 1_000);
	}

	push = (stream: StreamName, line: string): void => {
		const lines = this.pending[stream];
		lines.push(line);
		if (lines.length >= 50) void this.flush();
	};

	async flush(): Promise<void> {
		const chunks: BuildLogChunk[] = [];
		for (const stream of ['stdout', 'stderr'] as const) {
			const lines = this.pending[stream].splice(0, 500);
			if (lines.length) chunks.push({ stream, lines });
		}
		if (!chunks.length) return;
		this.chain = this.chain
			.then(async () => {
				for (const chunk of chunks) await this.client.log(this.buildId, chunk);
			})
			.catch((error: unknown) => {
				console.error(`[builder] ${this.buildId} log stream failed: ${errorText(error)}`);
			});
		await this.chain;
	}

	async stop(): Promise<void> {
		clearInterval(this.timer);
		await this.flush();
	}
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Executes one claimed job: clone, build inside the sandbox, upload the output zip, report. Every
 * failure path reports `failed`; a report that never arrives is recovered by the control plane's
 * stale-claim sweep.
 */
export class JobRunner {
	private readonly cache: BuildCacheManager;

	constructor(
		private readonly config: BuilderConfig,
		private readonly client: ControlClient,
	) {
		this.cache = new BuildCacheManager({
			buildDir: config.buildDir,
			maxCacheBytes: config.cacheMaxBytes,
			maxTotalCacheBytes: config.cacheTotalMaxBytes,
		});
	}

	async run(job: BuildJob): Promise<void> {
		let tempDir: string | null = null;
		let preparedCache: PreparedCache | null = null;
		let commitSha = job.commitSha;
		let commitMessage: string | null = null;
		let logs: LogPump | null = null;
		try {
			validateBuildCommand(job.buildCommand);
			const rootDir = safeRelativeDir(job.rootDir, 'rootDir');
			const outputDir = safeRelativeDir(job.outputDir, 'outputDir');

			await mkdir(this.config.buildDir, { recursive: true });
			tempDir = await mkdtemp(join(this.config.buildDir, 'build-'));
			await cloneRef({ url: job.repoUrl, ref: job.ref, dir: tempDir, credentials: withCloneToken(this.config, job.auth?.password, { host: job.auth?.host, username: job.auth?.username }) });

			const info = await commitInfo(tempDir);
			commitSha = info.sha ?? commitSha;
			commitMessage = info.message;
			// A useful commit in the dashboard as soon as the clone succeeds.
			await this.client
				.report(job.buildId, {
					status: 'building',
					commitSha: commitSha ?? undefined,
					commitMessage: commitMessage?.slice(0, 2000),
				})
				.catch((error: unknown) => console.error(`[builder] ${job.buildId} progress report failed: ${errorText(error)}`));

			// A repository can make rootDir a symlink; never build (or later zip) outside the checkout.
			const workDir = await insideCheckout(tempDir, rootDir === '.' ? tempDir : join(tempDir, rootDir), 'rootDir');
			// A sandboxed build starts from an empty environment, so give it a HOME it can write and the
			// node's toolchains. Direct execution (development) keeps the developer's own.
			const buildEnv: Record<string, string> = { ...jobBuildEnv(job), GIT_TERMINAL_PROMPT: '0', CI: '1' };
			if (this.config.systemd) {
				buildEnv.HOME = join(tempDir, '.home');
				buildEnv.PATH = this.config.buildPath;
				await mkdir(buildEnv.HOME, { recursive: true });
			}
			// Isolated per-project package-manager cache (D504): only one BindPaths mount added.
			let cacheMount: SystemdBindMount | null = null;
			if (this.config.cacheEnabled && job.projectId) {
				const pm = await detectPackageManager(workDir, tempDir);
				if (pm) {
					preparedCache = await this.cache.prepare({
						projectId: job.projectId,
						trust: resolveEffectiveTrust(job.trust, job.ref),
						ref: job.ref,
						packageManager: pm,
						cacheEpoch: job.cacheEpoch ?? 0,
						buildUser: this.config.buildUser,
					});
					if (this.config.systemd && this.config.buildUser) {
						const mountTarget = join(buildEnv.HOME!, preparedCache.homeRelPath);
						await mkdir(mountTarget, { recursive: true });
						if (preparedCache.needsChown) {
							await this.handOver(preparedCache.hostDir);
							await this.cache.recordOwner(preparedCache, this.config.buildUser);
						}
						cacheMount = { source: preparedCache.hostDir, target: mountTarget };
						buildEnv[preparedCache.envVar] = mountTarget;
					} else {
						buildEnv[preparedCache.envVar] = preparedCache.hostDir;
					}
				}
			}
			if (this.config.buildUser) await this.handOver(tempDir);
			logs = new LogPump(job.buildId, this.client);
			const argv = this.config.systemd
				? systemdRunArgs({
						workDir,
						writableDir: tempDir,
						cacheMount,
						command: job.buildCommand,
						unit: unitName(job.buildId),
						memoryMax: this.config.memoryMax,
						cpuQuota: this.config.cpuQuota,
						timeoutSeconds: this.config.timeoutSeconds,
						user: this.config.buildUser,
						env: buildEnv,
					})
				: directRunArgs(job.buildCommand);
			const result = await runLogged(argv, {
				cwd: workDir,
				env: buildEnv,
				// The unit enforces the real timeout; this is the local watchdog.
				timeoutMs: (this.config.timeoutSeconds + 30) * 1_000,
				onLine: logs.push,
			});
			await logs.stop();
			logs = null;
			if (result.timedOut)
				throw new BuildFailure(`Build exceeded ${this.config.timeoutSeconds}s and was killed.`, null);
			if (result.code !== 0) throw new BuildFailure(`Build command exited with code ${result.code}.`, result.code);

			// Resolved after the build, which may have replaced outputDir with a symlink.
			const outputPath = await insideCheckout(
				tempDir,
				outputDir === '.' ? workDir : join(workDir, outputDir),
				'outputDir',
			);
			// Never ship the repository metadata or the build's scratch HOME as site content.
			const zipped = await zipDirectory(outputPath, {
				exclude: buildEnv.HOME ? [await realpath(buildEnv.HOME).catch(() => buildEnv.HOME!)] : [],
			});
			const upload = await fetch(job.uploadUrl, {
				method: 'PUT',
				headers: { 'content-type': 'application/zip' },
				body: zipped.zip,
			});
			if (!upload.ok) throw new Error(`Artifact upload failed: ${upload.status} ${await upload.text()}`);
			await this.client.report(job.buildId, {
				status: 'succeeded',
				commitSha: commitSha ?? undefined,
				commitMessage: commitMessage?.slice(0, 2000),
			});
			console.log(
				`[builder] ${job.buildId} succeeded (${zipped.fileCount} files, ${zipped.sizeBytes} bytes before zip)`,
			);
		} catch (error) {
			await logs?.stop().catch(() => undefined);
			const message = redactSecret(redactSecret(errorText(error), this.config.gitToken), job.auth?.password ?? null).slice(0, 4000);
			console.error(`[builder] ${job.buildId} failed: ${message}`);
			try {
				await this.client.report(job.buildId, {
					status: 'failed',
					error: message,
					commitSha: commitSha ?? undefined,
					commitMessage: commitMessage?.slice(0, 2000),
				});
			} catch (reportError) {
				console.error(`[builder] ${job.buildId} failure report failed: ${errorText(reportError)}`);
			}
		} finally {
			if (logs) await logs.stop().catch(() => undefined);
			if (preparedCache)
				await this.cache
					.finalize(preparedCache)
					.catch((error: unknown) => console.error(`[builder] ${job.buildId} cache prune failed: ${errorText(error)}`));
			if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	/** Give the checkout to the unprivileged build account; the daemon keeps only its own scratch. */
	private async handOver(dir: string): Promise<void> {
		const user = this.config.buildUser!;
		const result = await capture(['chown', '-R', '--no-dereference', `${user}:${user}`, dir]);
		if (result.code !== 0)
			throw new Error(`Could not hand the checkout to ${user}: ${result.stderr.trim().slice(0, 500) || `exit ${result.code}`}`);
	}
}

/** Resolve `path` (following symlinks) and require it to stay inside `root`. */
export async function insideCheckout(root: string, path: string, label: string): Promise<string> {
	const realRoot = await realpath(root);
	let resolved: string;
	try {
		resolved = await realpath(path);
	} catch {
		throw new BuildValidationError(`${label} "${relative(root, path) || '.'}" does not exist in the checkout`);
	}
	const rel = relative(realRoot, resolved);
	if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel))
		throw new BuildValidationError(`${label} resolves outside the repository`);
	return resolved;
}
