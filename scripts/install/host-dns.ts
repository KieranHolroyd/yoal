/**
 * Host DNS (D517): point the server's own resolver at Cloudflare (1.1.1.1) instead of whatever
 * the provider's DHCP handed out. Package downloads, ACME, webhooks and container lookups then
 * resolve the same way on every node, and a flaky provider resolver cannot stall an install.
 *
 * Two hosts are handled; anything else is left alone with a warning:
 * - systemd-resolved (`/etc/resolv.conf` → `/run/systemd/resolve/…`): a drop-in sets the global
 *   servers and `Domains=~.`, so they win over per-link DHCP servers for every name.
 * - A plain `/etc/resolv.conf` file: its `nameserver` lines are replaced (the original is kept as
 *   a backup) and, where dhclient is used, an enter hook stops a lease renewal rewriting it.
 *
 * `--keep-dns` (or YOAL_KEEP_DNS=1) skips the whole step. The caller verifies a lookup works
 * afterwards and calls `revertHostDns` if it does not (a network that blocks outside DNS).
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** Cloudflare's resolvers. glibc reads at most three `nameserver` lines. */
export const HOST_DNS_SERVERS = ['1.1.1.1', '1.0.0.1', '2606:4700:4700::1111'];
export const HOST_DNS_FALLBACK = ['2606:4700:4700::1001', '8.8.8.8'];

export const RESOLV_CONF = '/etc/resolv.conf';
export const RESOLV_CONF_BACKUP = '/etc/resolv.conf.yoal-backup';
export const RESOLVED_DROP_IN = '/etc/systemd/resolved.conf.d/yoal-dns.conf';
export const DHCLIENT_HOOK = '/etc/dhcp/dhclient-enter-hooks.d/yoal-dns';

const MARKER = '# Written by the Yoal installer (D517): host DNS via Cloudflare. Its --uninstall removes this.';

export type HostResolver =
	| { kind: 'resolved' }
	| { kind: 'file' }
	/** A symlink to another manager (resolvconf, NetworkManager, …): not ours to rewrite. */
	| { kind: 'managed'; target: string }
	| { kind: 'missing' };

/**
 * True when `path` is its own mount point: a container runtime (Docker, Podman, LXC) bind-mounts
 * `/etc/resolv.conf` and owns it. It cannot be renamed over (EBUSY), and the runtime's resolver
 * (Docker's 127.0.0.11, say) is what resolves the other containers' names.
 */
export function isMountPoint(path: string, mountInfo = readMountInfo()): boolean {
	// mountinfo field 5 is the mount point, with spaces and the like octal-escaped.
	return mountInfo.split('\n').some((line) => line.split(' ')[4] === path);
}

function readMountInfo(): string {
	try {
		return readFileSync('/proc/self/mountinfo', 'utf8');
	} catch {
		return '';
	}
}

export function detectHostResolver(path = RESOLV_CONF, mountInfo?: string): HostResolver {
	let stat;
	try {
		stat = lstatSync(path);
	} catch {
		return { kind: 'missing' };
	}
	if (!stat.isSymbolicLink())
		return isMountPoint(path, mountInfo) ? { kind: 'managed', target: 'a bind mount (container runtime)' } : { kind: 'file' };
	const target = readlinkSync(path);
	return target.includes('/run/systemd/resolve/') ? { kind: 'resolved' } : { kind: 'managed', target };
}

export function resolvedDropIn(servers = HOST_DNS_SERVERS, fallback = HOST_DNS_FALLBACK): string {
	return [
		MARKER,
		'[Resolve]',
		`DNS=${servers.join(' ')}`,
		`FallbackDNS=${fallback.join(' ')}`,
		// Route every name to the global servers above rather than the per-link DHCP ones.
		'Domains=~.',
		'',
	].join('\n');
}

/** Replace the `nameserver` lines, keeping `search`, `options` and other lines as they were. */
export function rewriteResolvConf(current: string, servers = HOST_DNS_SERVERS): string {
	const kept = current
		.split('\n')
		.filter((line) => !/^\s*nameserver\s/.test(line) && line.trim() !== MARKER)
		.join('\n')
		.trim();
	return [MARKER, ...servers.map((server) => `nameserver ${server}`), ...(kept ? [kept] : []), ''].join('\n');
}

export function hostDnsAlreadySet(current: string, servers = HOST_DNS_SERVERS): boolean {
	const nameservers = current
		.split('\n')
		.map((line) => /^\s*nameserver\s+(\S+)/.exec(line)?.[1])
		.filter((value): value is string => Boolean(value));
	return nameservers.length === servers.length && servers.every((server, index) => nameservers[index] === server);
}

/** dhclient sources enter hooks before it writes resolv.conf; a no-op `make_resolv_conf` keeps ours. */
export const DHCLIENT_HOOK_SCRIPT = `${MARKER}\nmake_resolv_conf() { :; }\n`;

export interface HostDnsDeps {
	run: (cmd: string[]) => { code: number };
	log: (message: string) => void;
	dryRun: boolean;
}

export type HostDnsChange = 'resolved' | 'file' | 'unchanged' | 'skipped';

function writeAtomic(path: string, content: string, mode = 0o644): void {
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.yoal-tmp`;
	writeFileSync(tmp, content, { mode });
	renameSync(tmp, path);
}

export function applyHostDns(deps: HostDnsDeps, resolver = detectHostResolver()): HostDnsChange {
	const servers = HOST_DNS_SERVERS.join(', ');
	switch (resolver.kind) {
		case 'resolved': {
			const content = resolvedDropIn();
			if (existsSync(RESOLVED_DROP_IN) && readFileSync(RESOLVED_DROP_IN, 'utf8') === content) {
				deps.log(`host DNS already ${servers} (systemd-resolved)`);
				return 'unchanged';
			}
			if (deps.dryRun) {
				deps.log(`would write ${RESOLVED_DROP_IN} (DNS=${servers}) and restart systemd-resolved`);
				return 'resolved';
			}
			writeAtomic(RESOLVED_DROP_IN, content);
			deps.run(['systemctl', 'restart', 'systemd-resolved']);
			deps.log(`host DNS set to ${servers} via ${RESOLVED_DROP_IN}`);
			return 'resolved';
		}
		case 'file': {
			const current = readFileSync(RESOLV_CONF, 'utf8');
			if (hostDnsAlreadySet(current)) {
				deps.log(`host DNS already ${servers} (${RESOLV_CONF})`);
				return 'unchanged';
			}
			const hook = existsSync(dirname(DHCLIENT_HOOK));
			if (deps.dryRun) {
				deps.log(`would set the nameservers in ${RESOLV_CONF} to ${servers} (backup ${RESOLV_CONF_BACKUP})`);
				if (hook) deps.log(`would add ${DHCLIENT_HOOK} so DHCP renewals keep them`);
				return 'file';
			}
			// Keep the first original only: a re-run must not back up our own file over it.
			if (!existsSync(RESOLV_CONF_BACKUP)) writeFileSync(RESOLV_CONF_BACKUP, current, { mode: 0o644 });
			writeAtomic(RESOLV_CONF, rewriteResolvConf(current));
			if (hook) writeAtomic(DHCLIENT_HOOK, DHCLIENT_HOOK_SCRIPT);
			deps.log(`host DNS set to ${servers} in ${RESOLV_CONF} (original kept at ${RESOLV_CONF_BACKUP})`);
			return 'file';
		}
		case 'managed':
			deps.log(`warning: ${RESOLV_CONF} is managed by ${resolver.target}; left as is (set ${servers} there if wanted)`);
			return 'skipped';
		case 'missing':
			deps.log(`warning: ${RESOLV_CONF} does not exist; host DNS left as is`);
			return 'skipped';
	}
}

/** Undo `applyHostDns`: the uninstall path, and a failed post-change lookup. */
export function revertHostDns(deps: HostDnsDeps): boolean {
	let changed = false;
	if (existsSync(RESOLVED_DROP_IN)) {
		if (deps.dryRun) deps.log(`would remove ${RESOLVED_DROP_IN}`);
		else {
			rmSync(RESOLVED_DROP_IN, { force: true });
			deps.run(['systemctl', 'restart', 'systemd-resolved']);
		}
		changed = true;
	}
	if (existsSync(RESOLV_CONF_BACKUP)) {
		if (deps.dryRun) deps.log(`would restore ${RESOLV_CONF} from ${RESOLV_CONF_BACKUP}`);
		else if (detectHostResolver().kind === 'file') renameSync(RESOLV_CONF_BACKUP, RESOLV_CONF);
		else rmSync(RESOLV_CONF_BACKUP, { force: true });
		changed = true;
	}
	if (existsSync(DHCLIENT_HOOK)) {
		if (deps.dryRun) deps.log(`would remove ${DHCLIENT_HOOK}`);
		else rmSync(DHCLIENT_HOOK, { force: true });
		changed = true;
	}
	return changed;
}
