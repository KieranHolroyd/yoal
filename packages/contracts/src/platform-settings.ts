/**
 * Platform settings that live in the control plane's `/etc/yoal/yoal.env` and are set from the
 * dashboard (docs/OPS.md §2): one entry per key, with what the form shows and how a value is
 * checked. Saving goes through the root helper's `configure` action (platform-config.ts) like every
 * other platform setting: it writes the file, restarts the control plane and puts the old file back
 * if the new settings do not come up. On an HA install the primary records what it applied and each
 * standby applies the same values on its own host (platform-env-sync).
 *
 * Booleans are Platform → Environment → Switches toggles (system-settings.ts); the platform object store has its own
 * action because switching it can copy data (platform-config.ts `object-store`).
 */

export type PlatformSettingSection = 'signin' | 'certificates' | 'platform' | 'ha';

export interface PlatformSettingSpec {
	key: string;
	section: PlatformSettingSection;
	label: string;
	description: string;
	/** What the form shows; `secret` is write-only (a blank field keeps the saved value). */
	input: 'text' | 'url' | 'number' | 'select' | 'secret' | 'list';
	options?: readonly { value: string; label: string }[];
	placeholder?: string;
	/** What the control plane uses when the key is unset, in words. */
	defaultText: string;
	/** null when valid; otherwise the reason, read after the label ("must be …"). */
	validate: (value: string) => string | null;
	/** Applies once the control plane restarts (every key here does: they are read at start). */
	restart: true;
}

const PRINTABLE = /^[\x20-\x7e]*$/;
const HOSTNAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function httpsUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && !url.username && !url.password && value.length <= 2048;
	} catch {
		return false;
	}
}

function httpUrl(value: string): boolean {
	try {
		const url = new URL(value);
		return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
	} catch {
		return false;
	}
}

const token = (min: number, max: number) => (value: string) =>
	new RegExp(`^[\\x21-\\x7e]{${min},${max}}$`).test(value) ? null : `must be ${min}–${max} printable characters with no spaces`;

const integer = (min: number, max: number) => (value: string) => {
	const n = Number(value);
	return /^\d+$/.test(value) && n >= min && n <= max ? null : `must be a whole number from ${min.toLocaleString('en-GB')} to ${max.toLocaleString('en-GB')}`;
};

const oneOf = (values: readonly string[]) => (value: string) => (values.includes(value) ? null : `must be one of ${values.join(', ')}`);

/** `nodeId=url[,nodeId=url…]`, the shape `parseControlAddresses` (core config) accepts. */
export function validateControlAddresses(value: string): string | null {
	const entries = value.split(',').map((entry) => entry.trim()).filter(Boolean);
	if (entries.length === 0) return 'must list at least one nodeId=https://address';
	const seen = new Set<string>();
	for (const entry of entries) {
		const at = entry.indexOf('=');
		const nodeId = at > 0 ? entry.slice(0, at).trim() : '';
		const url = at > 0 ? entry.slice(at + 1).trim() : '';
		if (!/^[A-Za-z0-9_-]{1,100}$/.test(nodeId) || !httpUrl(url)) return `has "${entry}": use nodeId=https://address`;
		if (seen.has(nodeId)) return `names ${nodeId} twice`;
		seen.add(nodeId);
	}
	return value.length > 4096 ? 'must be at most 4096 characters' : null;
}

export const PLATFORM_SETTINGS: readonly PlatformSettingSpec[] = [
	// ---------------------------------------------------------------- sign-in
	{
		key: 'GITHUB_CLIENT_ID',
		section: 'signin',
		label: 'GitHub OAuth client ID',
		description:
			'"Sign in with GitHub": an OAuth app (GitHub → Settings → Developer settings) with the callback <origin>/api/auth/callback/github. Set the ID and the secret together. Not the GitHub App used for deploys.',
		input: 'text',
		defaultText: 'GitHub sign-in off',
		validate: (value) => (/^[A-Za-z0-9._-]{4,100}$/.test(value) ? null : 'must be the client ID GitHub shows (letters, digits, . _ -)'),
		restart: true,
	},
	{
		key: 'GITHUB_CLIENT_SECRET',
		section: 'signin',
		label: 'GitHub OAuth client secret',
		description: 'The secret of that OAuth app.',
		input: 'secret',
		defaultText: 'GitHub sign-in off',
		validate: token(10, 200),
		restart: true,
	},
	{
		key: 'GITLAB_CLIENT_ID',
		section: 'signin',
		label: 'GitLab application ID',
		description:
			'"Sign in with GitLab": an application on gitlab.com or your own instance with the redirect URI <origin>/api/auth/callback/gitlab and the scope read_user. Set the ID and the secret together.',
		input: 'text',
		defaultText: 'GitLab sign-in off',
		validate: (value) => (/^[A-Za-z0-9._-]{4,200}$/.test(value) ? null : 'must be the application ID GitLab shows'),
		restart: true,
	},
	{
		key: 'GITLAB_CLIENT_SECRET',
		section: 'signin',
		label: 'GitLab application secret',
		description: 'The secret of that application.',
		input: 'secret',
		defaultText: 'GitLab sign-in off',
		validate: token(10, 200),
		restart: true,
	},
	{
		key: 'GITLAB_ISSUER',
		section: 'signin',
		label: 'GitLab instance',
		description: 'A self-managed GitLab, e.g. https://gitlab.example.com. Leave empty for gitlab.com.',
		input: 'url',
		placeholder: 'https://gitlab.example.com',
		defaultText: 'https://gitlab.com',
		validate: (value) => (httpsUrl(value) ? null : 'must be an https:// address'),
		restart: true,
	},
	{
		key: 'YOAL_SSO_DEFAULT_ROLE',
		section: 'signin',
		label: 'Role for new SSO members',
		description: 'What a person who signs in through an org’s SSO for the first time gets. "No access" waits for an admin to grant a role.',
		input: 'select',
		options: [
			{ value: 'viewer', label: 'Viewer' },
			{ value: 'none', label: 'No access' },
		],
		defaultText: 'Viewer',
		validate: oneOf(['viewer', 'none']),
		restart: true,
	},
	// ---------------------------------------------------------------- certificates
	{
		key: 'YOAL_ACME_CA',
		section: 'certificates',
		label: 'ACME directory',
		description:
			'Where certificates are requested. Leave empty for Let’s Encrypt; use its staging directory (https://acme-staging-v02.api.letsencrypt.org/directory) to test without hitting rate limits.',
		input: 'url',
		placeholder: 'https://acme-v02.api.letsencrypt.org/directory',
		defaultText: 'Let’s Encrypt',
		validate: (value) => (httpsUrl(value) ? null : 'must be an https:// ACME directory URL'),
		restart: true,
	},
	{
		key: 'YOAL_CLOUDFLARE_ZONE_ID',
		section: 'certificates',
		label: 'Cloudflare zone ID',
		description:
			'The zone Yoal writes DNS records in (email records, DNS failover). Or set the zone name instead. Uses the Cloudflare token from Domains.',
		input: 'text',
		defaultText: 'found from the zone name',
		validate: (value) => (/^[a-f0-9]{32}$/.test(value) ? null : 'must be the 32-character zone ID from the Cloudflare dashboard'),
		restart: true,
	},
	{
		key: 'YOAL_CLOUDFLARE_ZONE_NAME',
		section: 'certificates',
		label: 'Cloudflare zone name',
		description: 'The zone by name, e.g. example.com, when you do not have its ID.',
		input: 'text',
		placeholder: 'example.com',
		defaultText: 'none',
		validate: (value) => (HOSTNAME.test(value) ? null : 'must be a domain name'),
		restart: true,
	},
	// ---------------------------------------------------------------- platform
	{
		key: 'YOAL_EDGE_NODE_ID',
		section: 'platform',
		label: 'Edge node',
		description: 'The node that terminates the platform’s own ingress. Pinning it stops the control plane from moving it to another node.',
		input: 'select',
		defaultText: 'the first node that joined',
		validate: (value) => (/^[A-Za-z0-9_-]{1,100}$/.test(value) ? null : 'must be a node id'),
		restart: true,
	},
	{
		key: 'YOAL_STORAGE_OBJECT_MAX_BYTES',
		section: 'platform',
		label: 'Largest upload (bytes)',
		description: 'The largest single object an upload through the platform storage API may be.',
		input: 'number',
		placeholder: '104857600',
		defaultText: '100 MiB',
		validate: integer(1_048_576, 5 * 1024 ** 4),
		restart: true,
	},
	{
		key: 'YOAL_CLOUD_SHELL_IMAGE',
		section: 'platform',
		label: 'Cloud shell image',
		description: 'An OCI image reference for cloud shells instead of the image this release ships.',
		input: 'text',
		placeholder: 'ghcr.io/example/shell:1.2',
		defaultText: 'the release’s cloud shell image',
		validate: (value) =>
			/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::\d+)?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/.test(value)
				? null
				: 'must be an image reference, e.g. ghcr.io/example/shell:1.2',
		restart: true,
	},
	{
		key: 'YOAL_VAPID_SUBJECT',
		section: 'platform',
		label: 'Web Push contact',
		description: 'The contact push services may use about this install’s notifications: a mailto: address or an https:// page.',
		input: 'text',
		placeholder: 'mailto:ops@example.com',
		defaultText: 'the platform origin',
		validate: (value) =>
			/^mailto:[^\s@<>"]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,}$/i.test(value) || httpsUrl(value)
				? null
				: 'must be a mailto: address or an https:// address',
		restart: true,
	},
	{
		key: 'YOAL_REPO',
		section: 'platform',
		label: 'Release repository',
		description: 'The GitHub repository signed releases come from (owner/name). Change it only for a fork that signs its own releases.',
		input: 'text',
		placeholder: 'KieranHolroyd/yoal',
		defaultText: 'KieranHolroyd/yoal',
		validate: (value) => (/^[\w.-]{1,39}\/[\w.-]{1,100}$/.test(value) ? null : 'must be owner/name'),
		restart: true,
	},
	{
		key: 'YOAL_RELEASE_CHANNEL',
		section: 'platform',
		label: 'Upgrade channel',
		description: 'Which releases `yoal-upgrade` and the setup checks compare against. Platform → Updates picks the updater’s own channel.',
		input: 'select',
		options: [
			{ value: 'stable', label: 'Stable' },
			{ value: 'edge', label: 'Edge' },
		],
		defaultText: 'Stable',
		validate: oneOf(['stable', 'edge']),
		restart: true,
	},
	// ---------------------------------------------------------------- high availability
	{
		key: 'YOAL_CONTROL_ADDRESSES',
		section: 'ha',
		label: 'Control-plane addresses',
		description:
			'Each control-plane node and the address agents reach it on, as nodeId=https://address, comma-separated. Agents try them in turn when the primary moves. Leave empty to use the platform origin only.',
		input: 'list',
		placeholder: 'node_a=https://10.47.0.2:3000, node_b=https://10.47.0.3:3000',
		defaultText: 'the platform origin',
		validate: validateControlAddresses,
		restart: true,
	},
];

const BY_KEY = new Map(PLATFORM_SETTINGS.map((spec) => [spec.key, spec]));

export function platformSetting(key: string): PlatformSettingSpec | undefined {
	return BY_KEY.get(key);
}

export function platformSettingKeys(section: PlatformSettingSection): string[] {
	return PLATFORM_SETTINGS.filter((spec) => spec.section === section).map((spec) => spec.key);
}

/** Keys that must be set together, or not at all. */
export const PLATFORM_SETTING_PAIRS: readonly (readonly string[])[] = [
	['GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'],
	['GITLAB_CLIENT_ID', 'GITLAB_CLIENT_SECRET'],
];

/** Validate a value for one of these keys: null when valid. */
export function validatePlatformSetting(key: string, value: string): string | null {
	const spec = BY_KEY.get(key);
	if (!spec) return 'is not a platform setting';
	if (/[\r\n\0]/.test(value)) return 'must be a single line';
	if (!PRINTABLE.test(value)) return 'must be printable ASCII';
	return spec.validate(value);
}
