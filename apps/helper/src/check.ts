import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { CADDY_RESTART_DROP_IN, CADDY_UNIT, STOCK_CADDY_UNIT, caddyRestartDropIn } from '../../../scripts/systemd/caddy.ts';
import { caddyDataDirs } from './caddy-storage.ts';
import type { HelperConfig } from './config.ts';
import { DEFAULT_KEEPALIVED_PATHS, KeepalivedManager, type CommandResult } from './keepalived.ts';
import { PITR_CONFIG_DIRNAME, PITR_CONFIG_FILENAME, PITR_PGPASS_FILENAME, parsePitrStanza } from './pitr.ts';

/**
 * `yoal-helper check` (D445): a read-only preflight of this node, run as root on the host. It runs
 * the probes the helper's own modules already use — the Caddy unit and its restart drop-in, the
 * groups the running Caddy holds, Caddy's data directory, disk use under the helper's directories,
 * keepalived when this node holds a VIP, PITR configs, and whether this binary carries fault
 * verbs — and prints pass, warn or fail for each. It writes, starts and restarts nothing.
 */

export type HelperCheckStatus = 'pass' | 'warn' | 'fail';

export interface HelperCheck {
	id: string;
	title: string;
	status: HelperCheckStatus;
	detail: string;
	/** The exact command or step that clears it; absent on pass. */
	fix?: string;
}

export interface HelperCheckReport {
	ok: boolean;
	counts: Record<HelperCheckStatus, number>;
	checks: HelperCheck[];
}

/** Disk thresholds, the same as the fleet doctor's (`DISK_WARN_PERCENT`, `DISK_FAIL_PERCENT`). */
export const CHECK_DISK_WARN_PERCENT = 85;
export const CHECK_DISK_FAIL_PERCENT = 95;

export interface HelperCheckDeps {
	/** Null when the config itself does not load (`config` then fails). */
	config: HelperConfig | null;
	configError?: string;
	uid: number;
	run: (argv: string[]) => Promise<CommandResult>;
	/** Free and total bytes of the filesystem holding `path`, or null if it cannot be read. */
	statfs: (path: string) => Promise<{ freeBytes: number; totalBytes: number } | null>;
	readFile: (path: string) => Promise<string | null>;
	/** File mode bits (`0o600`), or null when missing. */
	mode: (path: string) => Promise<number | null>;
	readdir: (path: string) => Promise<string[]>;
	exists: (path: string) => Promise<boolean>;
	procRoot?: string;
	keepalivedConfigPath?: string;
	/** Probes a build adds (the lab's fault build lists its active faults). */
	extra?: () => Promise<HelperCheck[]>;
}

const pass = (id: string, title: string, detail: string): HelperCheck => ({ id, title, status: 'pass', detail });

export async function runHelperChecks(deps: HelperCheckDeps): Promise<HelperCheckReport> {
	const checks: HelperCheck[] = [];
	checks.push(
		deps.uid === 0
			? pass('root', 'Running as root', 'Every probe can read what it needs.')
			: {
					id: 'root',
					title: 'Not running as root',
					status: 'warn',
					detail: `uid ${deps.uid}: some probes (other users' /proc entries, 0600 configs) may read as unknown.`,
					fix: 'sudo yoal-helper check',
				},
	);
	checks.push(
		deps.config
			? pass('config', 'Helper configuration', `State ${deps.config.stateDir}, runtime ${deps.config.runtimeDir}, units ${deps.config.unitDir}.`)
			: {
					id: 'config',
					title: 'The helper configuration does not load',
					status: 'fail',
					detail: deps.configError ?? 'unknown error',
					fix: 'Fix the YOAL_HELPER_* values in the helper unit (systemctl cat yoal-helper), then systemctl restart yoal-helper.',
				},
	);
	const systemctl = deps.config?.systemctlPath ?? '/usr/bin/systemctl';
	checks.push(...(await caddyChecks(deps, systemctl)));
	if (deps.config) checks.push(...(await diskChecks(deps, deps.config)));
	checks.push(...(await keepalivedChecks(deps, systemctl)));
	if (deps.config) checks.push(...(await pitrChecks(deps, deps.config)));
	checks.push(...(deps.extra ? await deps.extra() : [pass('faults', 'No fault injection', 'This is a release build: it carries no fault verbs.')]));
	const counts: Record<HelperCheckStatus, number> = { pass: 0, warn: 0, fail: 0 };
	for (const check of checks) counts[check.status] += 1;
	return { ok: counts.fail === 0, counts, checks };
}

async function caddyChecks(deps: HelperCheckDeps, systemctl: string): Promise<HelperCheck[]> {
	const out: HelperCheck[] = [];
	let unit: string | null = null;
	for (const candidate of [CADDY_UNIT, STOCK_CADDY_UNIT]) {
		const loaded = await deps.run([systemctl, 'show', '-p', 'LoadState', '--value', candidate]).catch(() => null);
		const state = loaded?.stdout.trim();
		if (loaded && loaded.code === 0 && state && state !== 'not-found' && state !== 'masked') {
			unit = candidate;
			break;
		}
	}
	if (!unit)
		return [
			{
				id: 'caddy.unit',
				title: 'No Caddy unit',
				status: 'fail',
				detail: `Neither ${CADDY_UNIT} nor ${STOCK_CADDY_UNIT} is loaded.`,
				fix: 'Re-run the installer on this node, or install Caddy and the yoal-caddy unit.',
			},
		];
	const show = await deps.run([systemctl, 'show', '-p', 'ActiveState', '-p', 'MainPID', unit]).catch(() => null);
	const props = Object.fromEntries(
		(show?.stdout ?? '')
			.split('\n')
			.map((line) => line.split('='))
			.filter((pair) => pair.length >= 2)
			.map(([key, ...rest]) => [key!.trim(), rest.join('=').trim()]),
	);
	const active = props.ActiveState === 'active';
	out.push(
		active
			? pass('caddy.unit', `${unit} is active`, `Main PID ${props.MainPID ?? '?'}.`)
			: {
					id: 'caddy.unit',
					title: `${unit} is not active`,
					status: 'fail',
					detail: `ActiveState=${props.ActiveState ?? 'unknown'}.`,
					fix: `journalctl -u ${unit} -n 50, then systemctl restart ${unit}`,
				},
	);
	if (unit === STOCK_CADDY_UNIT && deps.config) {
		const path = join(deps.config.unitDir, `${STOCK_CADDY_UNIT}.d`, CADDY_RESTART_DROP_IN);
		const body = await deps.readFile(path);
		out.push(
			body === caddyRestartDropIn()
				? pass('caddy.restart-drop-in', 'Caddy restarts on failure', `${path} is current.`)
				: {
						id: 'caddy.restart-drop-in',
						title: body === null ? 'The Caddy restart drop-in is missing' : 'The Caddy restart drop-in differs',
						status: 'warn',
						detail: `${path} ${body === null ? 'does not exist' : 'is not the content this helper writes'}; a crashed Caddy may stay down.`,
						fix: 'systemctl restart yoal-helper (it writes the drop-in at start and reloads systemd; Caddy is not restarted).',
					},
		);
	}
	const pid = Number(props.MainPID ?? 0);
	if (active && pid > 0) out.push(await caddyGroupCheck(deps, unit, pid));
	const dataDirs = caddyDataDirs();
	const found: string[] = [];
	for (const dir of dataDirs) if (await deps.exists(dir)) found.push(dir);
	out.push(
		found.length > 0
			? pass('caddy.data-dir', 'Caddy data directory', `${found.join(', ')}.`)
			: {
					id: 'caddy.data-dir',
					title: 'No Caddy data directory',
					status: 'warn',
					detail: `None of ${dataDirs.join(', ')} exists, so Caddy has not stored a certificate yet (or YOAL_CADDY_DATA_DIR points elsewhere).`,
					fix: 'Expected right after an install; otherwise check that Caddy can write its data dir (journalctl -u caddy).',
				},
	);
	return out;
}

/** The 0.19.25 bug: a Caddy started before its `SupplementaryGroups=yoal` drop-in loaded. */
async function caddyGroupCheck(deps: HelperCheckDeps, unit: string, pid: number): Promise<HelperCheck> {
	const group = deps.config?.controlSocketGroup ?? 'yoal';
	const groupFile = (await deps.readFile('/etc/group')) ?? '';
	const line = groupFile.split('\n').find((entry) => entry.startsWith(`${group}:`));
	const gid = line ? Number(line.split(':')[2]) : NaN;
	if (!Number.isInteger(gid))
		return { id: 'caddy.groups', title: `No ${group} group`, status: 'warn', detail: `/etc/group has no ${group} entry to compare Caddy's groups with.`, fix: 'Re-run the installer.' };
	const status = await deps.readFile(join(deps.procRoot ?? '/proc', String(pid), 'status'));
	if (!status) return { id: 'caddy.groups', title: "Caddy's groups could not be read", status: 'warn', detail: `/proc/${pid}/status is not readable.`, fix: 'sudo yoal-helper check' };
	const field = (name: string) =>
		(status.split('\n').find((entry) => entry.startsWith(`${name}:`)) ?? '').slice(name.length + 1).trim().split(/\s+/).filter(Boolean).map(Number);
	const groups = [...field('Gid').slice(0, 1), ...field('Groups')];
	return groups.includes(gid)
		? pass('caddy.groups', `Caddy is in the ${group} group`, `PID ${pid} holds gid ${gid}, so it can read the sites the agent writes.`)
		: {
				id: 'caddy.groups',
				title: `Caddy is not in the ${group} group`,
				status: 'fail',
				detail: `PID ${pid} holds groups ${groups.join(' ') || 'none'}; ${group} is ${gid}. Static sites and function assets fail until it restarts.`,
				fix: `systemctl daemon-reload && systemctl restart ${unit}`,
			};
}

async function diskChecks(deps: HelperCheckDeps, config: HelperConfig): Promise<HelperCheck[]> {
	const out: HelperCheck[] = [];
	const paths = [...new Set([config.stateDir, config.runtimeDir, ...config.releaseDirs])];
	const seen = new Set<string>();
	for (const path of paths) {
		const stat = await deps.statfs(path);
		if (!stat || stat.totalBytes <= 0) continue;
		// Directories on one filesystem report the same numbers; show each filesystem once.
		const key = `${stat.totalBytes}:${stat.freeBytes}`;
		if (seen.has(key)) continue;
		seen.add(key);
		const used = Math.round(((stat.totalBytes - stat.freeBytes) / stat.totalBytes) * 100);
		const free = `${Math.round(stat.freeBytes / 1024 ** 3)} GiB free`;
		out.push(
			used >= CHECK_DISK_WARN_PERCENT
				? {
						id: 'disk',
						title: `${path} is ${used}% full`,
						status: used >= CHECK_DISK_FAIL_PERCENT ? 'fail' : 'warn',
						detail: `${free} of ${Math.round(stat.totalBytes / 1024 ** 3)} GiB.`,
						fix: 'yoal prune --apply removes old releases and images; or grow the disk.',
					}
				: pass('disk', `${path}: ${used}% used`, `${free}.`),
		);
	}
	return out.length > 0 ? out : [{ id: 'disk', title: 'Disk use could not be read', status: 'warn', detail: `None of ${paths.join(', ')} could be read.`, fix: 'Run as root; if it still fails, the installer has not created these directories on this node.' }];
}

async function keepalivedChecks(deps: HelperCheckDeps, systemctl: string): Promise<HelperCheck[]> {
	const configPath = deps.keepalivedConfigPath ?? DEFAULT_KEEPALIVED_PATHS.configPath;
	if (!(await deps.exists(configPath))) return [pass('keepalived', 'No floating address on this node', `${configPath} does not exist.`)];
	const manager = new KeepalivedManager({ paths: { configPath, systemctlPath: systemctl }, runner: deps.run });
	const status = await manager.status().catch(() => null);
	if (!status) return [{ id: 'keepalived', title: 'keepalived status could not be read', status: 'warn', detail: `${configPath} exists.`, fix: 'systemctl status keepalived' }];
	if (!status.running)
		return [
			{
				id: 'keepalived',
				title: 'keepalived is configured but not running',
				status: 'fail',
				detail: `${status.virtualAddress ?? 'The VIP'} on ${status.interface ?? '?'} cannot move to this node.`,
				fix: 'systemctl start keepalived (Platform → High availability → Steering restarts it on apply).',
			},
		];
	return [
		pass(
			'keepalived',
			'keepalived is running',
			`${status.virtualAddress ?? 'The VIP'} on ${status.interface ?? '?'}: ${status.addressPresent ? 'held by this node' : 'held by a peer'}.`,
		),
	];
}

/** PITR configs carry repository credentials: each must parse and be readable by root only. */
async function pitrChecks(deps: HelperCheckDeps, config: HelperConfig): Promise<HelperCheck[]> {
	const ids = await deps.readdir(config.runtimeDir).catch(() => [] as string[]);
	const out: HelperCheck[] = [];
	let count = 0;
	for (const id of ids.sort()) {
		const dir = join(config.runtimeDir, id, PITR_CONFIG_DIRNAME);
		const conf = join(dir, PITR_CONFIG_FILENAME);
		const body = await deps.readFile(conf);
		if (body === null) continue;
		count += 1;
		if (!parsePitrStanza(body))
			out.push({ id: 'pitr', title: `${id}: the PITR config has no stanza`, status: 'fail', detail: `${conf} does not name a stanza, so archiving fails.`, fix: 'Turn PITR off and on again for this database (Databases → Backups → PITR).' });
		for (const file of [conf, join(dir, PITR_PGPASS_FILENAME)]) {
			const mode = await deps.mode(file);
			if (mode !== null && (mode & 0o077) !== 0)
				out.push({ id: 'pitr', title: `${file} is readable by others`, status: 'fail', detail: `Mode ${(mode & 0o777).toString(8)}; it holds repository credentials.`, fix: `chmod 600 ${file}` });
		}
	}
	if (out.length > 0) return out;
	return [pass('pitr', 'PITR configs', count === 0 ? 'No database on this node archives with PITR.' : `${count} PITR config${count === 1 ? '' : 's'} parse and are root-only.`)];
}

/** The report as a table: failures first with their fix, passes one line each. */
export function formatHelperChecks(report: HelperCheckReport): string {
	const label: Record<HelperCheckStatus, string> = { pass: 'ok', warn: 'WARN', fail: 'FAIL' };
	const rank: Record<HelperCheckStatus, number> = { fail: 0, warn: 1, pass: 2 };
	const lines = [
		`yoal-helper check: ${report.ok ? 'healthy' : 'needs attention'} (${report.counts.pass} ok, ${report.counts.warn} warn, ${report.counts.fail} fail)`,
	];
	for (const check of [...report.checks].sort((a, b) => rank[a.status] - rank[b.status])) {
		lines.push(`${label[check.status].padEnd(4)}  ${check.id.padEnd(22)}  ${check.title}`);
		if (check.status === 'pass') continue;
		lines.push(`${' '.repeat(30)}${check.detail}`);
		if (check.fix) lines.push(`${' '.repeat(30)}fix: ${check.fix}`);
	}
	return lines.join('\n');
}

/** Real dependencies for the host. */
export function hostCheckDeps(options: {
	config: HelperConfig | null;
	configError?: string;
	run: (argv: string[]) => Promise<CommandResult>;
	extra?: () => Promise<HelperCheck[]>;
}): HelperCheckDeps {
	return {
		config: options.config,
		...(options.configError ? { configError: options.configError } : {}),
		uid: typeof process.getuid === 'function' ? process.getuid() : -1,
		run: options.run,
		statfs: async (path) => {
			try {
				const stat = await fs.statfs(path);
				return { freeBytes: Number(stat.bavail) * Number(stat.bsize), totalBytes: Number(stat.blocks) * Number(stat.bsize) };
			} catch {
				return null;
			}
		},
		readFile: (path) => fs.readFile(path, 'utf8').catch(() => null),
		mode: async (path) => {
			try {
				return (await fs.stat(path)).mode & 0o7777;
			} catch {
				return null;
			}
		},
		readdir: (path) => fs.readdir(path),
		exists: async (path) => {
			try {
				await fs.access(path);
				return true;
			} catch {
				return false;
			}
		},
		...(options.extra ? { extra: options.extra } : {}),
	};
}

/** `yoal-helper check [--json]`: prints the report and returns the exit code (1 on any fail). */
export async function checkCommand(
	argv: string[],
	options: { loadConfig: () => HelperConfig; run: (argv: string[]) => Promise<CommandResult>; extra?: () => Promise<HelperCheck[]> },
): Promise<number> {
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log('Usage: yoal-helper check [--json]\n\nRead-only preflight of this node. Exit status 1 when anything fails.');
		return 0;
	}
	let config: HelperConfig | null = null;
	let configError: string | undefined;
	try {
		config = options.loadConfig();
	} catch (error) {
		configError = error instanceof Error ? error.message : String(error);
	}
	const report = await runHelperChecks(
		hostCheckDeps({ config, ...(configError ? { configError } : {}), run: options.run, ...(options.extra ? { extra: options.extra } : {}) }),
	);
	console.log(argv.includes('--json') ? JSON.stringify(report, null, 2) : formatHelperChecks(report));
	return report.ok ? 0 : 1;
}
