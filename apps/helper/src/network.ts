import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { AI_SERVER_BRIDGE } from './validate.ts';
import { defaultRunner, type CommandRunner } from './wireguard.ts';

/**
 * Overlay firewall (docs/CLUSTERING.md §4.1, phase C1).
 *
 * The helper owns one small firewall policy: the underlay WireGuard port and only the overlay
 * ports a node actually serves. It prefers the host's existing manager (ufw or firewalld) when one
 * is active, and otherwise writes a dedicated `inet yoal` nftables table. It never edits the
 * host's own filter table.
 */

/** One TCP port, or an inclusive `[from, to]` range. */
export type OverlayPort = number | readonly [number, number];

/**
 * Provider listeners another node dials over the overlay (docs/CLUSTERING.md §4.3): the agent
 * listens on the overlay address with the service's own host port, for cross-node database and
 * private-storage attachments and for read replicas streaming from their primary (C7). Each
 * listener requires a pinned client certificate, so opening the range on the overlay interface
 * exposes nothing without one. Mirrors `DATABASE_PORT_MIN/MAX` and `STORAGE_PORT_MIN/MAX`.
 */
export const OVERLAY_PROVIDER_PORTS: readonly OverlayPort[] = [
	/** AI model server host ports (mirrors `AI_SERVER_PORT_MIN/MAX`, docs/AI.md §7.1). */
	[14800, 14999],
	[15432, 16431],
	[19000, 19999],
	/** mTLS database member RPC (HA-PLANES H31, mirrors `MEMBER_RPC_DEFAULT_PORT`). */
	25100,
];

/**
 * Consumer endpoint ports (HA-PLAN H24): primary and pool endpoints, then read endpoints. Keep in
 * step with `endpointPortRange` and `readEndpointPortRange` in `@yoal/contracts`; the helper does
 * not depend on that package, so a unit test pins the literals the guard renders.
 */
export const ENDPOINT_PORT_RANGES: readonly OverlayPort[] = [
	[21000, 21999],
	[23000, 23999],
];

export interface NetworkPaths {
	interface: string;
	wireguardPort: number;
	/** TCP ports reachable over the overlay: Caddy 8080 plus the provider listener ranges. */
	overlayTcpPorts: OverlayPort[];
	nftPath: string;
	ufwPath: string;
	firewallCmdPath: string;
	configPath: string;
}

export const DEFAULT_NETWORK_PATHS: NetworkPaths = {
	interface: 'wg0',
	wireguardPort: 51820,
	overlayTcpPorts: [8080, ...OVERLAY_PROVIDER_PORTS],
	nftPath: 'nft',
	ufwPath: 'ufw',
	firewallCmdPath: 'firewall-cmd',
	configPath: '/etc/yoal/network/yoal.nft',
};

export type FirewallBackend = 'ufw' | 'firewalld' | 'nftables' | 'none';

export class NetworkManager {
	private readonly paths: NetworkPaths;
	private readonly runner: CommandRunner;

	constructor(options: { paths?: Partial<NetworkPaths>; runner?: CommandRunner } = {}) {
		this.paths = { ...DEFAULT_NETWORK_PATHS, ...options.paths };
		this.runner = options.runner ?? defaultRunner;
	}

	/**
	 * Open the underlay port and restrict overlay TCP to the served ports. Idempotent.
	 *
	 * `forwardCidrs` are routed prefixes behind this node (the Kubernetes machine supernet, docs/
	 * KUBERNETES.md §10): traffic from the overlay to a machine container is forwarded, not
	 * delivered locally, so it needs a forward allowance rather than an input port.
	 */
	async apply(options: { forwardCidrs?: string[] } = {}): Promise<{ backend: FirewallBackend; opened: number }> {
		const forward = (options.forwardCidrs ?? []).filter(isIPv4Cidr);
		const ufw = await this.runner([this.paths.ufwPath, 'status']);
		if (ufw.code === 0 && /Status:\s*active/i.test(ufw.stdout)) {
			await this.expect([this.paths.ufwPath, 'allow', `${this.paths.wireguardPort}/udp`], 'ufw allow wireguard');
			for (const cidr of forward)
				await this.expect(
					[this.paths.ufwPath, 'route', 'allow', 'in', 'on', this.paths.interface, 'to', cidr],
					'ufw route allow machines',
				);
			for (const port of this.paths.overlayTcpPorts)
				await this.expect(
					[this.paths.ufwPath, 'allow', 'in', 'on', this.paths.interface, 'to', 'any', 'port', portSpec(port, ':'), 'proto', 'tcp'],
					'ufw allow overlay',
				);
			await this.applyMachineNat(forward);
			return { backend: 'ufw', opened: 1 + this.paths.overlayTcpPorts.length };
		}

		const firewalld = await this.runner([this.paths.firewallCmdPath, '--state']);
		if (firewalld.code === 0 && /^running\s*$/i.test(firewalld.stdout.trim())) {
			await this.expect(
				[this.paths.firewallCmdPath, '--permanent', `--add-port=${this.paths.wireguardPort}/udp`],
				'firewalld wireguard port',
			);
			await this.expect(
				[this.paths.firewallCmdPath, '--permanent', '--zone=trusted', `--add-interface=${this.paths.interface}`],
				'firewalld trusted overlay',
			);
			await this.expect([this.paths.firewallCmdPath, '--reload'], 'firewalld reload');
			await this.applyMachineNat(forward);
			return { backend: 'firewalld', opened: 1 + this.paths.overlayTcpPorts.length };
		}

		// No host manager detected: a dedicated table with a default-drop overlay chain.
		await this.applyMachineNat(forward);
		await fs.mkdir(dirname(this.paths.configPath), { recursive: true, mode: 0o755 });
		await fs.writeFile(this.paths.configPath, this.renderNftables(forward), { mode: 0o644 });
		const check = await this.runner([this.paths.nftPath, '-c', '-f', this.paths.configPath]);
		if (check.code !== 0) throw new Error(`nftables check failed: ${check.stderr.trim()}`);
		await this.expect([this.paths.nftPath, '-f', this.paths.configPath], 'nftables apply');
		return { backend: 'nftables', opened: this.paths.overlayTcpPorts.length };
	}

	/**
	 * Kubernetes machine traffic between nodes (docs/KUBERNETES.md §10, S3). netavark masquerades
	 * everything leaving a bridge, so a machine on node B would see machine A's traffic coming from
	 * A's `wg0` address, and etcd's peer check (source IP against the peer certificate) refuses the
	 * join. A source NAT to itself, before netavark's chain, keeps machine-to-machine traffic on its
	 * real addresses. Its own table, so it applies whichever firewall backend the host uses.
	 */
	async applyMachineNat(cidrs: string[]): Promise<void> {
		const path = this.paths.configPath.replace(/yoal\.nft$/, 'yoal-k8s.nft');
		if (cidrs.length === 0) {
			const exists = await this.runner([this.paths.nftPath, 'list', 'table', 'inet', 'yoal-k8s']);
			if (exists.code === 0) await this.runner([this.paths.nftPath, 'delete', 'table', 'inet', 'yoal-k8s']);
			await fs.rm(path, { force: true });
			return;
		}
		await fs.mkdir(dirname(path), { recursive: true, mode: 0o755 });
		await fs.writeFile(path, this.renderMachineNat(cidrs), { mode: 0o644 });
		const check = await this.runner([this.paths.nftPath, '-c', '-f', path]);
		if (check.code !== 0) throw new Error(`nftables check failed: ${check.stderr.trim()}`);
		await this.expect([this.paths.nftPath, '-f', path], 'nftables machine nat');
	}

	renderMachineNat(cidrs: string[]): string {
		const rules = cidrs.map((cidr) => `\t\tip saddr ${cidr} ip daddr ${cidr} snat ip to ip saddr`).join('\n');
		return `table inet yoal-k8s
delete table inet yoal-k8s
table inet yoal-k8s {
\tchain postrouting {
\t\ttype nat hook postrouting priority srcnat - 10; policy accept;
${rules}
\t}
}
`;
	}

	/**
	 * The endpoint guard (HA-PLAN H24). The agent's forwarder listens on loopback and, for
	 * containers, on each container network's gateway address (`10.89.0.1`). Linux accepts a packet
	 * for any local address on any interface, so without this a container on another org's bridge,
	 * or a host on the underlay that routes the gateway subnet at this node, could reach a gateway
	 * listener. The rule drops a new connection to an endpoint port unless it arrives on loopback or
	 * on the interface that owns its destination address (`fib daddr . iif`). It names no address or
	 * bridge, so it never needs re-rendering when Podman renumbers. Its own table, applied whatever
	 * firewall backend the host uses (like `yoal-k8s`). Idempotent; takes no input.
	 */
	async applyEndpointGuard(): Promise<{ table: string }> {
		const path = this.endpointGuardPath();
		await fs.mkdir(dirname(path), { recursive: true, mode: 0o755 });
		await fs.writeFile(path, this.renderEndpointGuard(), { mode: 0o644 });
		const check = await this.runner([this.paths.nftPath, '-c', '-f', path]);
		if (check.code !== 0) throw new Error(`nftables check failed: ${check.stderr.trim()}`);
		await this.expect([this.paths.nftPath, '-f', path], 'nftables endpoint guard');
		return { table: 'inet yoal-endpoints' };
	}

	/**
	 * Let one container network reach the endpoint ports on its own gateway (D522). ufw drops
	 * container-to-host traffic by default, and an accept in another table cannot undo that, so the
	 * rule goes into ufw itself. firewalld needs none: Podman puts its bridges in the trusted zone.
	 * Without a host firewall manager nothing drops it. The guard above still applies first.
	 */
	async allowEndpointInput(subnet: string, gateway: string): Promise<{ backend: FirewallBackend }> {
		if (!isIPv4Cidr(subnet) || !isIPv4Cidr(`${gateway}/32`)) throw new Error(`invalid container network ${subnet} (${gateway})`);
		const ufw = await this.runner([this.paths.ufwPath, 'status']);
		if (ufw.code !== 0 || !/Status:\s*active/i.test(ufw.stdout)) return { backend: 'none' };
		for (const port of ENDPOINT_PORT_RANGES)
			await this.expect(
				[this.paths.ufwPath, 'allow', 'from', subnet, 'to', gateway, 'port', portSpec(port, ':'), 'proto', 'tcp'],
				'ufw allow endpoint gateway',
			);
		return { backend: 'ufw' };
	}

	endpointGuardPath(): string {
		return join(dirname(this.paths.configPath), 'yoal-endpoints.nft');
	}

	renderEndpointGuard(): string {
		const ports = ENDPOINT_PORT_RANGES.map((port) => portSpec(port, '-')).join(', ');
		return `table inet yoal-endpoints
delete table inet yoal-endpoints
table inet yoal-endpoints {
\tchain input {
\t\ttype filter hook input priority -10; policy accept;
\t\tiifname "lo" accept
\t\tct state new tcp dport { ${ports} } fib daddr . iif type != local drop
\t}
}
`;
	}

	/**
	 * Zero-egress guard for AI model servers (docs/AI.md §6.3, AI8). Model containers run on a
	 * standard Podman bridge (`yoal-ai0`) so host-loopback `PublishPort` works under Netavark
	 * (`Internal=true` breaks port publishing); this table drops every container-initiated packet
	 * leaving the bridge (both routed internet egress and connections to the host) while allowing
	 * replies to host-initiated loopback requests (`established,related`). Its own table, so it
	 * applies regardless of whether ufw, firewalld or nftables manages the host.
	 */
	async applyAiEgressGuard(bridge = AI_SERVER_BRIDGE): Promise<{ table: string }> {
		const path = this.aiEgressGuardPath();
		await fs.mkdir(dirname(path), { recursive: true, mode: 0o755 });
		await fs.writeFile(path, this.renderAiEgressGuard(bridge), { mode: 0o644 });
		const check = await this.runner([this.paths.nftPath, '-c', '-f', path]);
		if (check.code !== 0) throw new Error(`nftables check failed: ${check.stderr.trim()}`);
		await this.expect([this.paths.nftPath, '-f', path], 'nftables ai egress guard');
		return { table: 'inet yoal-ai-egress' };
	}

	aiEgressGuardPath(): string {
		return join(dirname(this.paths.configPath), 'yoal-ai-egress.nft');
	}

	renderAiEgressGuard(bridge = AI_SERVER_BRIDGE): string {
		if (!/^[a-zA-Z0-9._-]{1,15}$/.test(bridge)) throw new Error(`invalid AI bridge interface "${bridge}"`);
		return `table inet yoal-ai-egress
delete table inet yoal-ai-egress
table inet yoal-ai-egress {
\tchain forward {
\t\ttype filter hook forward priority -10; policy accept;
\t\tiifname "${bridge}" ct state established,related accept
\t\tiifname "${bridge}" drop
\t}
\tchain input {
\t\ttype filter hook input priority -10; policy accept;
\t\tiifname "${bridge}" ct state established,related accept
\t\tiifname "${bridge}" drop
\t}
}
`;
	}

	/**
	 * Ruleset rendered for review and for `nft -f`; no shell interpolation.
	 *
	 * Declare, delete, recreate: one `nft -f` transaction replaces the table, so a re-apply never
	 * appends a second copy of the chain (it did, once per reconcile). Replies to connections this
	 * node opened over the overlay come back to an ephemeral port, so established and related
	 * traffic is accepted before the port allowlist; without it an ingress could not reach a worker.
	 */
	renderNftables(forwardCidrs: string[] = []): string {
		const iface = this.paths.interface;
		const forward =
			forwardCidrs.length > 0
				? `\tchain forward {
\t\ttype filter hook forward priority -10; policy accept;
${forwardCidrs.map((cidr) => `\t\tiifname "${iface}" ip daddr ${cidr} accept`).join('\n')}
\t}
`
				: '';
		const accept = this.paths.overlayTcpPorts
			.map((port) => `\t\tiifname "${iface}" tcp dport ${portSpec(port, '-')} accept`)
			.join('\n');
		return `table inet yoal
delete table inet yoal
table inet yoal {
\tchain input {
\t\ttype filter hook input priority -10; policy accept;
\t\tiifname "${iface}" ct state established,related accept
\t\tiifname "${iface}" icmp type echo-request accept
${accept}
\t\tiifname "${iface}" drop
\t}
${forward}}
`;
	}

	private async expect(argv: string[], label: string): Promise<void> {
		const result = await this.runner(argv);
		if (result.code !== 0) throw new Error(`${label} failed: ${result.stderr.trim() || result.stdout.trim()}`);
	}
}

/**
 * An IPv4 CIDR with each octet <= 255 and a prefix of 0-32. Forward CIDRs are rendered into `ufw`
 * and nftables rules, so an out-of-range value must be dropped here, not reach the firewall apply.
 */
function isIPv4Cidr(cidr: string): boolean {
	const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr);
	if (!match) return false;
	const octets = match.slice(1, 5).map(Number);
	const prefix = Number(match[5]);
	return octets.every((octet) => octet <= 255) && prefix <= 32;
}

/** `8080`, or `15432:16431` (ufw) / `15432-16431` (nftables) for a range. Validated, never free text. */
function portSpec(port: OverlayPort, separator: ':' | '-'): string {
	const valid = (value: number) => Number.isInteger(value) && value >= 1 && value <= 65_535;
	if (typeof port === 'number') {
		if (!valid(port)) throw new Error(`invalid overlay port ${port}`);
		return String(port);
	}
	const [from, to] = port;
	if (!valid(from) || !valid(to) || from > to) throw new Error(`invalid overlay port range ${from}-${to}`);
	return `${from}${separator}${to}`;
}
