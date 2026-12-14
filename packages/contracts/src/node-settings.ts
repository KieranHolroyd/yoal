import { featureEnvKey, type FeatureName } from './features.ts';

/**
 * Settings each node's agent, builder and pipeline runner read from `/etc/yoal/agent.env`
 * (docs/OPS.md §2.2), set from the dashboard: a fleet-wide default and per-node overrides
 * (Platform → Environment → Values → Nodes). Desired state carries only a digest (`nodeEnv`); the agent fetches
 * the values, secrets included, from `/api/agent/node-env` and hands them to its root helper, which
 * rewrites exactly these keys in `agent.env`, restarts the agent and builder, and puts the old file
 * back if the agent does not come up. The helper validates every key again with its own copy of
 * these rules (apps/helper/src/node-env.ts).
 *
 * The feature flags the agent reads itself (`NODE_FLAG_FEATURES`) follow Platform → Environment → Switches: each
 * node gets the control plane's value, so a node's agent never disagrees with the platform.
 */

export type NodeSettingComponent = 'agent' | 'builder' | 'pipelines';

export interface NodeSettingSpec {
	key: string;
	component: NodeSettingComponent;
	label: string;
	description: string;
	input: 'text' | 'number' | 'select' | 'secret' | 'file';
	options?: readonly { value: string; label: string }[];
	placeholder?: string;
	defaultText: string;
	validate: (value: string) => string | null;
	/** `file`: the content is written to this path on the node and the key names the path. */
	path?: string;
}

const integer = (min: number, max: number) => (value: string) => {
	const n = Number(value);
	return /^\d+$/.test(value) && n >= min && n <= max ? null : `must be a whole number from ${min.toLocaleString('en-GB')} to ${max.toLocaleString('en-GB')}`;
};
const oneOf = (values: readonly string[]) => (value: string) => (values.includes(value) ? null : `must be one of ${values.join(', ')}`);
const BOOL = [
	{ value: '1', label: 'On' },
	{ value: '0', label: 'Off' },
] as const;

function listenAddresses(value: string): string | null {
	const entries = value.split(',').map((entry) => entry.trim());
	if (entries.length === 0 || entries.length > 8) return 'must list 1–8 addresses';
	for (const entry of entries) {
		const port = Number(entry.slice(entry.lastIndexOf(':') + 1));
		if (!/^(?:\[[0-9a-f:.]+\]|[0-9a-z.-]*):\d{1,5}$/i.test(entry) || port < 1 || port > 65535) return `has "${entry}": use :443 or 10.0.0.5:443`;
	}
	return null;
}

export const NODE_SETTINGS: readonly NodeSettingSpec[] = [
	// ---------------------------------------------------------------- agent
	{
		key: 'YOAL_CADDY_LISTEN',
		component: 'agent',
		label: 'Edge listen addresses',
		description: 'Where Caddy accepts traffic on this node, comma-separated. Bind a private address to keep a worker off the public internet.',
		input: 'text',
		placeholder: ':443,:80',
		defaultText: ':443,:80',
		validate: listenAddresses,
	},
	{
		key: 'YOAL_CERT_PROBE_ADDR',
		component: 'agent',
		label: 'Certificate probe',
		description: 'Where the agent checks the certificates Caddy serves (host:port), or off.',
		input: 'text',
		placeholder: '127.0.0.1:443',
		defaultText: 'loopback on the TLS port',
		validate: (value) => (value === 'off' || /^(?:\[[0-9a-f:.]+\]|[0-9a-z.-]+):\d{1,5}$/i.test(value) ? null : 'must be host:port or off'),
	},
	{
		key: 'YOAL_LOG_DRAIN',
		component: 'agent',
		label: 'Ship workload logs',
		description: 'Send app and service logs to the control plane (the Logs Explorer and log drains). Off keeps them in the node’s journal only.',
		input: 'select',
		options: BOOL,
		defaultText: 'On',
		validate: oneOf(['0', '1']),
	},
	{
		key: 'YOAL_LOG_DRAIN_INTERVAL_MS',
		component: 'agent',
		label: 'Log shipping interval (ms)',
		description: 'How often batched log lines are sent.',
		input: 'number',
		defaultText: '2000',
		validate: integer(500, 60_000),
	},
	{
		key: 'YOAL_TELEMETRY_SPOOL_BYTES',
		component: 'agent',
		label: 'Telemetry spool (bytes)',
		description: 'How much telemetry the node keeps on disk while the control plane is unreachable. Raise it on nodes that must ride out long outages.',
		input: 'number',
		defaultText: '32 MiB',
		validate: integer(1_048_576, 4 * 1024 ** 3),
	},
	{
		key: 'YOAL_TELEMETRY_SPOOL_BUCKETS',
		component: 'agent',
		label: 'Telemetry spool (minutes)',
		description: 'The most per-minute buckets the spool keeps.',
		input: 'number',
		defaultText: '5000',
		validate: integer(100, 1_000_000),
	},
	{
		key: 'YOAL_WORKLOAD_HEALTH_TIMEOUT_MS',
		component: 'agent',
		label: 'App health timeout (ms)',
		description: 'How long a new app copy may take to answer its health check before the deploy fails.',
		input: 'number',
		defaultText: '30000',
		validate: integer(1_000, 600_000),
	},
	{
		key: 'YOAL_ACCESS_CACHE_MS',
		component: 'agent',
		label: 'Access decision cache (ms)',
		description: 'How long the edge caches a Yoal Access allow; 0 checks every request.',
		input: 'number',
		defaultText: '15000',
		validate: integer(0, 3_600_000),
	},
	// ---------------------------------------------------------------- builder
	{
		key: 'YOAL_BUILDER_TIMEOUT_SECONDS',
		component: 'builder',
		label: 'Build timeout (s)',
		description: 'A git build that runs longer is stopped.',
		input: 'number',
		defaultText: '600',
		validate: integer(30, 86_400),
	},
	{
		key: 'YOAL_BUILDER_MEMORY_MAX',
		component: 'builder',
		label: 'Build memory limit',
		description: 'The systemd MemoryMax of each build, e.g. 2G or 1536M.',
		input: 'text',
		defaultText: '2G',
		validate: (value) => (/^\d{1,6}[KMGT]?$/.test(value) ? null : 'must be a size such as 2G or 1536M'),
	},
	{
		key: 'YOAL_BUILDER_CPU_QUOTA',
		component: 'builder',
		label: 'Build CPU quota',
		description: 'The systemd CPUQuota of each build: 100% is one core.',
		input: 'text',
		defaultText: '200%',
		validate: (value) => (/^\d{1,5}%$/.test(value) ? null : 'must be a percentage such as 200%'),
	},
	{
		key: 'YOAL_BUILDER_POLL_MS',
		component: 'builder',
		label: 'Build poll interval (ms)',
		description: 'How often a builder asks for work while builds are queued.',
		input: 'number',
		defaultText: '5000',
		validate: integer(500, 600_000),
	},
	{
		key: 'YOAL_BUILDER_IDLE_POLL_MS',
		component: 'builder',
		label: 'Idle poll interval (ms)',
		description: 'How often an idle builder asks for work.',
		input: 'number',
		defaultText: '30000',
		validate: integer(1_000, 3_600_000),
	},
	{
		key: 'YOAL_GIT_TOKEN',
		component: 'builder',
		label: 'Git token',
		description: 'An HTTPS token for private repositories on the hosts below. Prefer the GitHub App or a forge connection, which scope access per repository.',
		input: 'secret',
		defaultText: 'none',
		validate: (value) => (/^[\x21-\x7e]{8,512}$/.test(value) ? null : 'must be 8–512 printable characters with no spaces'),
	},
	{
		key: 'YOAL_GIT_TOKEN_HOSTS',
		component: 'builder',
		label: 'Git token hosts',
		description: 'The hosts the token is sent to, comma-separated.',
		input: 'text',
		placeholder: 'github.com',
		defaultText: 'github.com',
		validate: (value) =>
			value.split(',').every((host) => /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/i.test(host.trim())) ? null : 'must be hostnames, comma-separated',
	},
	{
		key: 'YOAL_GIT_SSH_KEY',
		component: 'builder',
		label: 'Git SSH key',
		description: 'A private key for git@ repositories, written to a root-only file on the node.',
		input: 'file',
		path: '/etc/yoal/git-ssh-key',
		defaultText: 'none',
		validate: (value) =>
			/^-----BEGIN [A-Z ]*PRIVATE KEY-----\n[\s\S]{20,16000}\n-----END [A-Z ]*PRIVATE KEY-----\n?$/.test(value.replace(/\r\n/g, '\n'))
				? null
				: 'must be a PEM or OpenSSH private key',
	},
	{
		key: 'YOAL_GIT_SSH_KNOWN_HOSTS',
		component: 'builder',
		label: 'Git known hosts',
		description: 'The known_hosts lines for those SSH hosts (ssh-keyscan output). Without them SSH clones are refused.',
		input: 'file',
		path: '/etc/yoal/git-known-hosts',
		defaultText: 'none',
		validate: (value) => (value.length <= 65_536 && /^[\x20-\x7e\n\r]+$/.test(value) ? null : 'must be known_hosts lines'),
	},
	// ---------------------------------------------------------------- pipelines
	{
		key: 'YOAL_PIPELINES',
		component: 'pipelines',
		label: 'Run pipelines',
		description: 'Let this node’s builder take CI pipeline jobs.',
		input: 'select',
		options: BOOL,
		defaultText: 'On',
		validate: oneOf(['0', '1']),
	},
	{
		key: 'YOAL_PIPELINE_MAX_JOBS',
		component: 'pipelines',
		label: 'Parallel jobs',
		description: 'How many pipeline jobs this node runs at once.',
		input: 'number',
		defaultText: '1',
		validate: integer(1, 64),
	},
	{
		key: 'YOAL_PIPELINE_POLL_MS',
		component: 'pipelines',
		label: 'Pipeline poll interval (ms)',
		description: 'How often the runner asks for jobs.',
		input: 'number',
		defaultText: '3000',
		validate: integer(500, 600_000),
	},
	{
		key: 'YOAL_PIPELINE_LABELS',
		component: 'pipelines',
		label: 'Runner labels',
		description: 'Labels jobs can ask for (runs-on), comma-separated, e.g. gpu,arm64.',
		input: 'text',
		defaultText: 'none',
		validate: (value) => (value.split(',').every((label) => /^[a-z0-9][a-z0-9._-]{0,62}$/i.test(label.trim())) ? null : 'must be labels, comma-separated'),
	},
	{
		key: 'YOAL_PIPELINE_ISOLATION',
		component: 'pipelines',
		label: 'Job isolation',
		description: 'auto uses a container when Podman is available; container requires it; sandbox runs jobs in a systemd sandbox.',
		input: 'select',
		options: [
			{ value: 'auto', label: 'Auto' },
			{ value: 'container', label: 'Container' },
			{ value: 'sandbox', label: 'Sandbox' },
		],
		defaultText: 'Auto',
		validate: oneOf(['auto', 'container', 'sandbox']),
	},
	{
		key: 'YOAL_PIPELINE_RUNNER_NAME',
		component: 'pipelines',
		label: 'Runner name',
		description: 'How this node’s runner is named in pipeline runs.',
		input: 'text',
		defaultText: 'the hostname',
		validate: (value) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(value) ? null : 'must be 1–63 letters, digits, . _ -'),
	},
	{
		key: 'YOAL_PIPELINE_CONTROL_URL',
		component: 'pipelines',
		label: 'Control-plane URL for jobs',
		description: 'The address job containers use to reach the control plane, when it differs from the node’s own.',
		input: 'text',
		defaultText: 'the node’s control URL',
		validate: (value) => {
			try {
				const url = new URL(value);
				return url.protocol === 'https:' || url.protocol === 'http:' ? null : 'must be an http(s) URL';
			} catch {
				return 'must be an http(s) URL';
			}
		},
	},
];

/** Agent-read feature flags: every node gets the control plane's value (Platform → Environment → Switches). */
export const NODE_FLAG_FEATURES: readonly FeatureName[] = ['PLATFORM_LOGS', 'EDGE_REQUEST_LOGS', 'OTLP_LOGS', 'PITR'];

/** Every key the helper may write into agent.env for the dashboard (flags included). */
export function nodeManagedEnvKeys(): string[] {
	return [...NODE_SETTINGS.map((spec) => spec.key), ...NODE_FLAG_FEATURES.map((name) => featureEnvKey(name))].sort();
}

const BY_KEY = new Map(NODE_SETTINGS.map((spec) => [spec.key, spec]));

export function nodeSetting(key: string): NodeSettingSpec | undefined {
	return BY_KEY.get(key);
}

/** Null when valid. */
export function validateNodeSetting(key: string, value: string): string | null {
	const spec = BY_KEY.get(key);
	if (!spec) return 'is not a node setting';
	if (spec.input !== 'file' && /[\r\n\0]/.test(value)) return 'must be a single line';
	if (value.includes('\0')) return 'must not contain NUL';
	return spec.validate(value);
}

/** Agent capability: applies `nodeEnv` (fetches `/api/agent/node-env`, hands it to the helper). */
export const NODE_ENV_CAPABILITY = 'node-env';

/** What `/api/agent/node-env` returns. `files` holds `file` settings' contents by key. */
export interface NodeEnvPayload {
	digest: string;
	values: Record<string, string>;
	files: Record<string, string>;
}
