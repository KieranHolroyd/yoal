/**
 * The HA lab's AWS form, the plumbing its driver (`lab-aws.ts`) and the scenario library (through
 * `../lib/nodes.ts`) share: where the lab's local state lives, how to reach a node (SSH as Debian's
 * `admin`, then sudo), and how to power one off and on.
 *
 * State is local to this checkout, in `tests/lab/.state/aws/` (git-ignored): the throwaway SSH key,
 * the Terraform state, and `lab.json` (instance ids, public IPs, the expiry). Nothing here reads
 * an AWS credential: the `aws` CLI and Terraform find their own (profile, SSO, environment).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, type RunResult } from '../lib/docker.ts';
import type { LabFeatures } from '../lib/features.ts';

export const AWS_STATE_DIR = join(import.meta.dir, '..', '.state', 'aws');
export const AWS_OUT_DIR = join(import.meta.dir, '..', '.out', 'aws');
const STATE_FILE = join(AWS_STATE_DIR, 'lab.json');
export const SSH_KEY = join(AWS_STATE_DIR, 'id_ed25519');
export const KNOWN_HOSTS = join(AWS_STATE_DIR, 'known_hosts');
/** Debian's cloud images log in as `admin`, with passwordless sudo. */
export const SSH_USER = 'admin';

export interface AwsNode {
	instanceId: string;
	/** The instance's public IPv4 (SSH, lab-a's edge). A stop and start changes it; `powerOn` re-reads it. */
	publicIp: string;
	privateIp: string;
}

export interface AwsLabState {
	/** Six hex digits; every AWS name and the `yoal-lab` tag carry it. */
	labId: string;
	region: string;
	instanceType: string;
	/** Who may reach SSH and the edge (port 80): the operator's address, /32 by default. */
	adminCidr: string;
	createdAt: string;
	/** ISO time every running node powers itself off, which terminates it. */
	expiresAt: string;
	availabilityZone?: string;
	nodes: Record<string, AwsNode>;
	/** `up --feature NAME=0|1`, merged across runs, as in the container form. */
	features?: LabFeatures;
}

export function readAwsState(): AwsLabState | null {
	try {
		return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as AwsLabState;
	} catch {
		return null;
	}
}

export function writeAwsState(state: AwsLabState): void {
	mkdirSync(AWS_STATE_DIR, { recursive: true, mode: 0o700 });
	writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export function requireAwsState(): AwsLabState {
	const state = readAwsState();
	if (!state || !Object.keys(state.nodes).length) throw new Error('no AWS lab in this checkout: run `bun tests/lab/aws/lab-aws.ts up` first');
	return state;
}

export function awsNode(name: string, state = requireAwsState()): AwsNode {
	const node = state.nodes[name];
	if (!node) throw new Error(`${name} is not part of the AWS lab (it has ${Object.keys(state.nodes).join(', ')})`);
	return node;
}

// --- expiry ------------------------------------------------------------------------------------

const MAX_TTL_MS = 24 * 3600_000;

/** `90m`, `3h`, `1h30m`, `45s` → milliseconds. */
export function parseDuration(text: string): number {
	const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(text.trim());
	if (!match || !text.trim() || match.slice(1).every((part) => part === undefined)) throw new Error(`a duration is like 3h, 90m or 1h30m (got ${text})`);
	const [, h = '0', m = '0', s = '0'] = match;
	return (Number(h) * 3600 + Number(m) * 60 + Number(s)) * 1000;
}

/** RFC 3339 UTC to the second, as Terraform and EventBridge Scheduler take it. */
export function expiryFrom(now: number, ttlMs: number): string {
	if (ttlMs < 10 * 60_000) throw new Error('a lab lives at least 10 minutes (--ttl 10m)');
	if (ttlMs > MAX_TTL_MS) throw new Error('a lab lives at most 24h; extend it later if you need longer');
	return new Date(now + ttlMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function formatRemaining(expiresAt: string, now = Date.now()): string {
	const ms = Date.parse(expiresAt) - now;
	if (ms <= 0) return 'expired';
	const minutes = Math.round(ms / 60_000);
	return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m left` : `${minutes}m left`;
}

// --- SSH -------------------------------------------------------------------------------------

/** One argument for a POSIX shell, single-quoted. */
export function shellQuote(arg: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
	return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * The remote command for argv run as root: `sudo env K=V … sh -c 'cd "$0" && exec "$@"' <dir> argv…`,
 * every piece quoted, so the remote shell never interprets an argument.
 */
export function remoteCommand(argv: string[], options: { env?: Record<string, string>; workdir?: string } = {}): string {
	const env = Object.entries(options.env ?? {}).map(([key, value]) => {
		if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`bad environment variable name ${key}`);
		return `${key}=${value}`;
	});
	const words = ['sudo', ...(env.length ? ['env', ...env] : []), ...(options.workdir ? ['sh', '-c', 'cd "$0" && exec "$@"', options.workdir] : []), ...argv];
	return words.map(shellQuote).join(' ');
}

/**
 * SSH options for a lab node. The host key is pinned per instance id (`HostKeyAlias`), not per
 * address, so a public IP that AWS hands out again later never meets an old key; connections are
 * multiplexed (one TCP+SSH handshake per node for a whole scenario).
 */
export function sshOptions(node: AwsNode): string[] {
	return [
		'-i', SSH_KEY,
		'-o', 'IdentitiesOnly=yes',
		'-o', 'BatchMode=yes',
		'-o', 'StrictHostKeyChecking=accept-new',
		'-o', `UserKnownHostsFile=${KNOWN_HOSTS}`,
		'-o', `HostKeyAlias=${node.instanceId}`,
		'-o', 'ConnectTimeout=10',
		'-o', 'ServerAliveInterval=10',
		'-o', 'ServerAliveCountMax=3',
		'-o', 'ControlMaster=auto',
		'-o', `ControlPath=${controlPath()}`,
		'-o', 'ControlPersist=300',
		'-o', 'LogLevel=ERROR',
	];
}

function controlPath(): string {
	// %C is a hash of host, port and user: short enough for the socket path limit.
	return join(tmpdir(), 'yoal-lab-aws-%C');
}

export function sshArgv(name: string, argv: string[], options: { env?: Record<string, string>; workdir?: string; tty?: boolean } = {}): string[] {
	const node = awsNode(name);
	return ['ssh', ...sshOptions(node), ...(options.tty ? ['-t'] : ['-T']), `${SSH_USER}@${node.publicIp}`, '--', remoteCommand(argv, options)];
}

export function sshExec(name: string, argv: string[], options: { stdin?: string | Uint8Array; allowFailure?: boolean; env?: Record<string, string>; workdir?: string; binary?: boolean } = {}): RunResult {
	return run(sshArgv(name, argv, options), { stdin: options.stdin, allowFailure: options.allowFailure, binary: options.binary });
}

/** Close a node's multiplexed connection (after a power-off, so nothing waits on a dead master). */
export function closeSsh(name: string): void {
	const state = readAwsState();
	const node = state?.nodes[name];
	if (!node) return;
	run(['ssh', ...sshOptions(node), '-O', 'exit', `${SSH_USER}@${node.publicIp}`], { allowFailure: true });
}

export async function waitForSsh(name: string, timeoutMs = 300_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let last = '';
	while (Date.now() < deadline) {
		const result = sshExec(name, ['true'], { allowFailure: true });
		if (result.code === 0) return;
		last = (result.stderr || result.stdout).trim();
		closeSsh(name);
		await Bun.sleep(5000);
	}
	throw new Error(`${name}: no SSH after ${Math.round(timeoutMs / 1000)} s: ${last.slice(-300)}`);
}

// --- EC2 -------------------------------------------------------------------------------------

export function awsCli(region: string, args: string[], options: { allowFailure?: boolean } = {}): RunResult {
	return run(['aws', '--region', region, '--output', 'json', ...args], { allowFailure: options.allowFailure, env: { AWS_PAGER: '' } });
}

export function instanceState(name: string, state = requireAwsState()): string {
	const result = awsCli(state.region, ['ec2', 'describe-instances', '--instance-ids', awsNode(name, state).instanceId, '--query', 'Reservations[0].Instances[0].State.Name'], { allowFailure: true });
	return result.code === 0 ? (JSON.parse(result.stdout) as string) : 'missing';
}

/**
 * Lose a node, as EC2 API calls: a shutdown from inside the guest would terminate the instance
 * (that is the lab's cost guard, see terraform/main.tf), so neither verb ever powers off from inside.
 * - `kill`: an EC2 force stop: no ACPI signal, the guest gets no chance to stop units or sync.
 * - `stop`: an orderly EC2 stop (ACPI shutdown: systemd stops every unit in order).
 */
export function powerOff(name: string, how: 'kill' | 'stop'): void {
	const state = requireAwsState();
	const node = awsNode(name, state);
	closeSsh(name);
	awsCli(state.region, ['ec2', 'stop-instances', ...(how === 'kill' ? ['--force'] : []), '--instance-ids', node.instanceId]);
}

/**
 * Start a lost node again, record its new public address, and wait until it answers SSH; Yoal's
 * units start on boot and rejoin over the underlay, whose addresses never change.
 */
export async function powerOn(name: string): Promise<void> {
	const state = requireAwsState();
	const node = awsNode(name, state);
	const deadline = Date.now() + 600_000;
	// An instance that is still stopping cannot be started yet.
	for (let current = instanceState(name, state); current !== 'stopped' && current !== 'running'; current = instanceState(name, state)) {
		if (Date.now() > deadline || current === 'missing' || current === 'terminated' || current === 'shutting-down')
			throw new Error(`${name}: cannot start an instance in state ${current}`);
		await Bun.sleep(3000);
	}
	closeSsh(name);
	if (instanceState(name, state) === 'stopped') awsCli(state.region, ['ec2', 'start-instances', '--instance-ids', node.instanceId]);
	let ip = '';
	while (!ip) {
		if (Date.now() > deadline) throw new Error(`${name}: no public address after start`);
		const out = awsCli(state.region, ['ec2', 'describe-instances', '--instance-ids', node.instanceId, '--query', 'Reservations[0].Instances[0].PublicIpAddress'], { allowFailure: true }).stdout.trim();
		ip = out && out !== 'null' ? (JSON.parse(out) as string) : '';
		if (!ip) await Bun.sleep(3000);
	}
	const fresh = readAwsState() ?? state;
	fresh.nodes[name] = { ...node, publicIp: ip };
	writeAwsState(fresh);
	await waitForSsh(name);
}

export function hasSshKey(): boolean {
	return existsSync(SSH_KEY) && existsSync(`${SSH_KEY}.pub`);
}
