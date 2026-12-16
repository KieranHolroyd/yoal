import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { ValidationError } from './validate.ts';

/**
 * The fixed `control/rollback` verb (D450): start `yoal-update-self rollback` on a control-plane host.
 *
 * The control plane cannot roll itself back. It runs as the unprivileged yoal user, and the rollback
 * stops and replaces it. So the dashboard records a request, the node agent on the control-plane
 * host picks it up, and the agent asks this helper (root) to start the root-owned updater in its own
 * transient unit, which outlives both the control plane and the agent being restarted.
 *
 * The only inputs are the version the caller expects to return to and the database mode. Everything
 * else is checked here, on the host: it must be a release-managed control-plane host
 * (`/opt/yoal/current` is a symlink), there must be a previous release, and that release's
 * `meta.json` must name the requested version. The updater then refuses on its own if the database
 * has migrations the previous release does not know and neither mode was chosen.
 */

export const CONTROL_ROLLBACK_DATABASE_MODES = ['keep', 'restore'] as const;
export type ControlRollbackDatabaseMode = (typeof CONTROL_ROLLBACK_DATABASE_MODES)[number];

export interface ControlRollbackRequest {
	toVersion: string;
	database: ControlRollbackDatabaseMode;
}

export interface ControlRollbackResult {
	/** The transient unit running the rollback. */
	unit: string;
	fromVersion: string | null;
	toVersion: string;
}

export interface ControlRollbackPaths {
	/** `/opt/yoal/current`: a symlink into the releases directory on a control-plane host. */
	currentLink: string;
	/** `/opt/yoal/previous`: the release a rollback returns to. */
	previousLink: string;
	/** The updater entry point (`/usr/local/sbin/yoal-update-self`). */
	updater: string;
}

export const DEFAULT_CONTROL_ROLLBACK_PATHS: ControlRollbackPaths = {
	currentLink: '/opt/yoal/current',
	previousLink: '/opt/yoal/previous',
	updater: '/usr/local/sbin/yoal-update-self',
};

export class ControlRollbackError extends Error {}

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** Validate the request body; anything unexpected is a 400. */
export function parseControlRollbackRequest(body: unknown): ControlRollbackRequest {
	if (typeof body !== 'object' || body === null || Array.isArray(body))
		throw new ValidationError('control rollback takes a JSON object');
	const record = body as Record<string, unknown>;
	for (const key of Object.keys(record))
		if (key !== 'toVersion' && key !== 'database') throw new ValidationError(`unexpected field ${key}`);
	const toVersion = record.toVersion;
	if (typeof toVersion !== 'string' || !VERSION.test(toVersion))
		throw new ValidationError('toVersion must be a release version like 1.2.3');
	const database = record.database ?? 'keep';
	if (typeof database !== 'string' || !(CONTROL_ROLLBACK_DATABASE_MODES as readonly string[]).includes(database))
		throw new ValidationError('database must be keep or restore');
	return { toVersion, database: database as ControlRollbackDatabaseMode };
}

/** The argv of the transient unit; fixed apart from the unit's timestamp and the database flag. */
export function renderControlRollbackArgv(
	systemdRun: string,
	updater: string,
	unit: string,
	database: ControlRollbackDatabaseMode,
): string[] {
	return [
		systemdRun,
		`--unit=${unit}`,
		'--collect',
		'--quiet',
		'--description=Yoal control-plane rollback (dashboard)',
		updater,
		'rollback',
		'--trigger',
		'dashboard',
		database === 'restore' ? '--restore-db' : '--keep-db',
	];
}

export interface ControlRollbackDeps {
	paths?: Partial<ControlRollbackPaths>;
	/** Absolute systemctl; `systemd-run` is expected beside it. */
	systemctlPath: string;
	exec?: (argv: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
	now?: () => number;
	log?: (level: 'info' | 'warn', message: string) => void;
}

export class ControlRollbacker {
	private readonly paths: ControlRollbackPaths;
	private readonly exec: NonNullable<ControlRollbackDeps['exec']>;
	private readonly now: () => number;

	constructor(private readonly deps: ControlRollbackDeps) {
		this.paths = { ...DEFAULT_CONTROL_ROLLBACK_PATHS, ...deps.paths };
		this.exec = deps.exec ?? execArgv;
		this.now = deps.now ?? Date.now;
	}

	async rollback(request: ControlRollbackRequest): Promise<ControlRollbackResult> {
		const current = await fs.lstat(this.paths.currentLink).catch(() => null);
		if (!current?.isSymbolicLink())
			throw new ControlRollbackError('this host is not a control-plane release host; nothing to roll back');
		const previous = await fs.readlink(this.paths.previousLink).catch(() => null);
		if (!previous) throw new ControlRollbackError('there is no previous release to roll back to');
		const previousVersion = await releaseVersion(this.paths.previousLink);
		if (previousVersion !== request.toVersion)
			throw new ControlRollbackError(
				`the previous release is ${previousVersion ?? 'of an unknown version'}, not ${request.toVersion}; refresh and try again`,
			);
		const fromVersion = await releaseVersion(this.paths.currentLink);
		const unit = `yoal-control-rollback-${Math.floor(this.now() / 1000)}`;
		const argv = renderControlRollbackArgv(
			join(dirname(this.deps.systemctlPath), 'systemd-run'),
			this.paths.updater,
			unit,
			request.database,
		);
		const result = await this.exec(argv);
		if (result.code !== 0)
			throw new ControlRollbackError(`systemd-run exited ${result.code}: ${result.stderr.trim().slice(0, 300)}`);
		this.deps.log?.('info', `started ${unit}: ${fromVersion ?? 'current'} → ${request.toVersion} (database: ${request.database})`);
		return { unit, fromVersion, toVersion: request.toVersion };
	}
}

async function releaseVersion(link: string): Promise<string | null> {
	try {
		const meta = JSON.parse(await fs.readFile(join(link, 'meta.json'), 'utf8')) as { version?: unknown };
		return typeof meta.version === 'string' ? meta.version : null;
	} catch {
		return null;
	}
}

function execArgv(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const [command, ...args] = argv;
		if (!command) return reject(new Error('Refusing to run an empty command'));
		const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
		child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
		child.on('error', reject);
		child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
	});
}
