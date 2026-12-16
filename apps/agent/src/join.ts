import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILD_VERSION } from './build-version.ts';
import {
	nodeJoinSchema,
	nodeRoleSchema,
	nodeZoneSchema,
	parseLabelList,
	parseTaintList,
	wireguardPublicKeySchema,
	wireguardStateSchema,
	type NodeJoin,
	type NodeRole,
	type NodeTaint,
	type WireguardState,
} from '@yoal/contracts';
import { atomicWriteFile } from './state.ts';

/**
 * `yoal-agent join <controlUrl> --token … --name …` exchanges a single-use join token for a node
 * identity, writes `${dataDir}/node.json` and prints the systemd EnvironmentFile lines.
 */

export const JOIN_USAGE = `Usage: yoal-agent join <controlUrl> (--token <joinToken> | --token-file <path|->) --name <name> [--data-dir <dir>] [--public-address <address>] [--network-mode yoal|external] [--wireguard-public-key <key>] [--zone <zone>] [--roles <role,...>] [--labels <key=value,...>] [--taints <key=value:NoSchedule,...>]\n(--token-file - reads the token from stdin; --token may also come from YOAL_JOIN_TOKEN, so it is not on the command line)`;

export class JoinError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'JoinError';
	}
}

export interface JoinOptions {
	controlUrl: string;
	token: string;
	name: string;
	dataDir: string;
	version: string;
	publicAddress?: string;
	networkMode?: 'yoal' | 'external';
	wireguardPublicKey?: string;
	/** HA Wave 5: sent with the join, as Nodes → Edit node would set them. */
	zone?: string;
	roles?: NodeRole[];
	/** D454: labels and taints the node starts with, over the join token's. */
	labels?: Record<string, string>;
	taints?: NodeTaint[];
}

export interface JoinedNode {
	controlUrl: string;
	nodeId: string;
	token: string;
	mode: 'edge' | 'worker';
	wireguard?: WireguardState;
	joinedAt: string;
}

type Env = Record<string, string | undefined>;
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export function nodeFilePath(dataDir: string): string {
	return join(dataDir, 'node.json');
}

function normalizeControlUrl(value: string): string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new JoinError(`Invalid control URL: ${value}`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:')
		throw new JoinError('Control URL must be http or https');
	return value.replace(/\/+$/, '');
}

function takeValue(args: string[], index: number, flag: string): string {
	const value = args[index + 1];
	if (value === undefined || value.startsWith('--'))
		throw new JoinError(`${flag} requires a value\n${JOIN_USAGE}`);
	return value;
}

/** Read `--token-file`: `-` is stdin. */
function readTokenSource(path: string): string {
	return readFileSync(path === '-' ? 0 : path, 'utf8');
}

/**
 * The token in a `--token-file`: its first non-empty line, either the bare token or the
 * `YOAL_JOIN_TOKEN=<token>` line of an env file.
 */
export function tokenFromFile(text: string): string | undefined {
	const line = text.split(/\r?\n/).map((entry) => entry.trim()).find(Boolean);
	if (!line) return undefined;
	const env = /^(?:export\s+)?YOAL_JOIN_TOKEN=(.*)$/.exec(line);
	return (env ? env[1]!.replace(/^['"]|['"]$/g, '') : line).trim() || undefined;
}

/** Parse the arguments after the `join` subcommand. */
export function parseJoinArgs(args: string[], env: Env = process.env, readText: (path: string) => string = readTokenSource): JoinOptions {
	const positionals: string[] = [];
	let token: string | undefined;
	let name: string | undefined;
	let publicAddress: string | undefined;
	let networkMode: 'yoal' | 'external' = 'external';
	let wireguardPublicKey: string | undefined;
	let zone: string | undefined;
	let roles: string[] | undefined;
	let tokenFile: string | undefined;
	let labels: Record<string, string> | undefined;
	let taints: NodeTaint[] | undefined;
	let dataDir = env.YOAL_DATA_DIR?.trim() || '/var/lib/yoal-agent';

	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		const equals = arg.indexOf('=');
		const flag = equals > 0 ? arg.slice(0, equals) : arg;

		if (
			flag === '--token' ||
			flag === '--name' ||
			flag === '--data-dir' ||
			flag === '--public-address' ||
			flag === '--network-mode' ||
			flag === '--wireguard-public-key' ||
			flag === '--zone' ||
			flag === '--roles' ||
			flag === '--token-file' ||
			flag === '--labels' ||
			flag === '--taints'
		) {
			const value = equals > 0 ? arg.slice(equals + 1) : takeValue(args, index, flag);
			if (equals < 0) index += 1;
			if (!value) throw new JoinError(`${flag} requires a value\n${JOIN_USAGE}`);
			if (flag === '--token') token = value;
			else if (flag === '--token-file') tokenFile = value;
			else if (flag === '--labels') {
				const parsed = parseLabelList(value);
				if (!parsed) throw new JoinError('--labels must be key=value pairs separated by commas (lowercase keys; yoal.io/ is reserved)');
				labels = { ...(labels ?? {}), ...parsed };
			} else if (flag === '--taints') {
				const parsed = parseTaintList(value);
				if (!parsed) throw new JoinError('--taints must be key[=value][:NoSchedule|PreferNoSchedule] entries separated by commas');
				taints = [...(taints ?? []), ...parsed];
			}
			else if (flag === '--name') name = value;
			else if (flag === '--data-dir') dataDir = value;
			else if (flag === '--network-mode') {
				if (value !== 'yoal' && value !== 'external') throw new JoinError('--network-mode must be yoal or external');
				networkMode = value;
			} else if (flag === '--wireguard-public-key') wireguardPublicKey = value;
			else if (flag === '--zone') zone = value;
			else if (flag === '--roles') roles = value.split(',').map((role) => role.trim()).filter(Boolean);
			else publicAddress = value;
			continue;
		}
		if (arg === '--help' || arg === '-h')
			throw new JoinError(JOIN_USAGE);
		if (arg.startsWith('--')) throw new JoinError(`Unknown option ${arg}\n${JOIN_USAGE}`);
		positionals.push(arg);
	}

	if (positionals.length !== 1) throw new JoinError(`Expected one control URL\n${JOIN_USAGE}`);
	if (tokenFile !== undefined) {
		if (token !== undefined) throw new JoinError('Use --token or --token-file, not both');
		let text: string;
		try {
			text = readText(tokenFile);
		} catch (error) {
			throw new JoinError(`Cannot read ${tokenFile === '-' ? 'the token from stdin' : tokenFile}: ${error instanceof Error ? error.message : String(error)}`);
		}
		token = tokenFromFile(text);
		if (!token) throw new JoinError(`${tokenFile === '-' ? 'stdin' : tokenFile} holds no join token`);
	}
	token ??= env.YOAL_JOIN_TOKEN?.trim() || undefined;
	if (!token) throw new JoinError(`--token is required\n${JOIN_USAGE}`);
	if (!name) throw new JoinError(`--name is required\n${JOIN_USAGE}`);
	if (token.length < 20) throw new JoinError('Join token must be at least 20 characters');
	if (name.length > 120) throw new JoinError('--name must be at most 120 characters');
	if (publicAddress && publicAddress.length > 253)
		throw new JoinError('--public-address must be at most 253 characters');
	if (wireguardPublicKey && !wireguardPublicKeySchema.safeParse(wireguardPublicKey).success)
		throw new JoinError('--wireguard-public-key must be a base64 WireGuard public key');
	if (zone !== undefined && !nodeZoneSchema.safeParse(zone).success)
		throw new JoinError('--zone must be 1–32 lowercase letters, digits and single hyphens');
	if (roles !== undefined && (roles.length === 0 || roles.some((role) => !nodeRoleSchema.safeParse(role).success)))
		throw new JoinError(`--roles must be a comma-separated list of ${nodeRoleSchema.options.join(', ')}`);

	return {
		controlUrl: normalizeControlUrl(positionals[0]!),
		token,
		name,
		dataDir: dataDir.replace(/\/+$/, '') || '/',
		version: env.YOAL_AGENT_VERSION?.trim() || BUILD_VERSION,
		...(publicAddress ? { publicAddress } : {}),
		...(networkMode === 'yoal' ? { networkMode, ...(wireguardPublicKey ? { wireguardPublicKey } : {}) } : {}),
		...(zone ? { zone } : {}),
		...(roles ? { roles: [...new Set(roles)] as NodeRole[] } : {}),
		...(labels && Object.keys(labels).length > 0 ? { labels } : {}),
		...(taints && taints.length > 0 ? { taints } : {}),
	};
}

/** Exchange the join token and persist the node identity (atomic, mode 0600). */
export async function joinNode(options: JoinOptions, fetchImpl: FetchLike = fetch): Promise<JoinedNode> {
	const body: NodeJoin = {
		token: options.token,
		name: options.name,
		version: options.version,
		networkMode: options.networkMode ?? 'external',
		...(options.publicAddress ? { publicAddress: options.publicAddress } : {}),
		...(options.networkMode === 'yoal' && options.wireguardPublicKey
			? { wireguardPublicKey: options.wireguardPublicKey }
			: {}),
		...(options.zone ? { zone: options.zone } : {}),
		...(options.roles ? { roles: options.roles } : {}),
		// Only sent when given, so a join against an older control plane looks as it always did.
		...(options.labels ? { labels: options.labels } : {}),
		...(options.taints ? { taints: options.taints } : {}),
	};
	const parsedBody = nodeJoinSchema.safeParse(body);
	if (!parsedBody.success)
		throw new JoinError(`Invalid join request: ${parsedBody.error.message}`);

	let response: Response;
	try {
		response = await fetchImpl(`${options.controlUrl}/api/agent/join`, {
			method: 'POST',
			signal: AbortSignal.timeout(30_000),
			headers: { 'content-type': 'application/json', accept: 'application/json' },
			body: JSON.stringify(parsedBody.data),
		});
	} catch (error) {
		throw new JoinError(
			`Could not reach ${options.controlUrl}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}

	const text = await response.text();
	if (!response.ok) {
		throw new JoinError(
			`Join failed (${response.status}): ${text.trim() || response.statusText || 'no response body'}`,
		);
	}

	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw new JoinError('Control plane returned invalid JSON');
	}
	if (typeof value !== 'object' || value === null) throw new JoinError('Control plane returned an invalid response');
	const record = value as Record<string, unknown>;
	if (typeof record.nodeId !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(record.nodeId))
		throw new JoinError('Response has a missing or invalid nodeId');
	if (typeof record.token !== 'string' || !/^[A-Za-z0-9_-]+$/.test(record.token))
		throw new JoinError('Response has a missing or invalid token');
	const mode = record.mode === 'edge' || record.mode === 'worker' ? record.mode : null;
	if (!mode) throw new JoinError('Response has an invalid node mode');
	const controlUrl =
		typeof record.controlUrl === 'string' && record.controlUrl
			? normalizeControlUrl(record.controlUrl)
			: options.controlUrl;

	const wireguard = wireguardStateSchema.safeParse(record.wireguard);
	const joined: JoinedNode = {
		controlUrl,
		nodeId: record.nodeId,
		token: record.token,
		mode,
		...(wireguard.success ? { wireguard: wireguard.data } : {}),
		joinedAt: new Date().toISOString(),
	};

	await atomicWriteFile(nodeFilePath(options.dataDir), `${JSON.stringify(joined)}\n`);
	return joined;
}

/** EnvironmentFile lines for `/etc/yoal/agent.env`. */
export function formatEnv(node: JoinedNode): string {
	return [
		`YOAL_CONTROL_URL=${node.controlUrl}`,
		`YOAL_NODE_ID=${node.nodeId}`,
		`YOAL_NODE_TOKEN=${node.token}`,
		`YOAL_NODE_MODE=${node.mode}`,
	].join('\n') + '\n';
}
