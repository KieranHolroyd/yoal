import { NETWORK_NAME_PATTERN, ValidationError, assertRecord, isPrivateIpv4 } from './validate.ts';
import type { CommandRunner } from './wireguard.ts';

/**
 * Container network gateways for the endpoint forwarder (HA-PLAN H24, D522).
 *
 * The forwarder listens on the gateway address of each organisation's network, and containers find
 * it there through `AddHost`. Podman picks the subnets, so only the node knows the address. This
 * verb takes network names, never addresses: it makes sure each managed network exists and answers
 * with the gateway of the ones the forwarder may bind. An address that is not this bridge's own (the
 * overlay, an underlay, another bridge) is never returned, which keeps the forwarder off the wire;
 * the endpoint guard then keeps other bridges away from it.
 */

/** Most networks one request names. Mirrors `GATEWAY_NETWORKS_MAX`. */
export const ENDPOINT_NETWORKS_MAX = 1_000;

export interface EndpointNetwork {
	name: string;
	gateway: string;
}

export interface EndpointNetworksApi {
	/** The gateways of the requested networks that can be served; a network that cannot is left out. */
	resolve(names: string[]): Promise<EndpointNetwork[]>;
}

export function parseEndpointNetworks(body: unknown): string[] {
	const value = assertRecord(body, 'request').networks;
	if (!Array.isArray(value)) throw new ValidationError('networks must be an array');
	if (value.length > ENDPOINT_NETWORKS_MAX) throw new ValidationError(`networks takes at most ${ENDPOINT_NETWORKS_MAX} names`);
	for (const name of value)
		if (typeof name !== 'string' || name.length > 100 || !NETWORK_NAME_PATTERN.test(name))
			throw new ValidationError('networks may only name "yoal-workloads" or "yoal-org-<id>"');
	return [...new Set(value as string[])];
}

interface InspectedNetwork {
	name: string;
	interfaceName: string;
	subnet: string;
	gateway: string;
}

export class EndpointNetworks implements EndpointNetworksApi {
	/** Gateways whose firewall allowance is in place, so an unchanged set runs no firewall command. */
	private readonly allowed = new Set<string>();

	constructor(
		private readonly options: {
			podmanPath: string;
			ipPath: string;
			runner: CommandRunner;
			/** Create the networks that do not exist yet (Quadlet units, like a workload apply does). */
			ensure(names: string[]): Promise<void>;
			/** Let the network's own containers reach the endpoint ports through a host firewall. */
			allowInput(subnet: string, gateway: string): Promise<void>;
			log?: (level: 'info' | 'warn', message: string) => void;
		},
	) {}

	async resolve(names: string[]): Promise<EndpointNetwork[]> {
		if (names.length === 0) return [];
		let found = await this.inspect(names);
		const missing = names.filter((name) => !found.has(name));
		if (missing.length > 0) {
			await this.options.ensure(missing);
			found = await this.inspect(names);
		}
		const holders = await this.addressHolders();
		const out: EndpointNetwork[] = [];
		for (const name of names) {
			const network = found.get(name);
			const reason = network ? this.refusal(network, holders) : 'Podman has no such bridge network';
			if (!network || reason) {
				this.options.log?.('warn', `${name}: ${reason}`);
				continue;
			}
			const key = `${network.subnet} ${network.gateway}`;
			if (!this.allowed.has(key)) {
				try {
					await this.options.allowInput(network.subnet, network.gateway);
				} catch (error) {
					this.options.log?.('warn', `${name}: ${error instanceof Error ? error.message : String(error)}`);
					continue;
				}
				this.allowed.add(key);
			}
			out.push({ name, gateway: network.gateway });
		}
		return out;
	}

	private refusal(network: InspectedNetwork, holders: Map<string, string[]>): string | null {
		if (!isPrivateIpv4(network.gateway)) return `${network.gateway} is not a private IPv4 gateway`;
		if (!inSubnet(network.gateway, network.subnet)) return `gateway ${network.gateway} is outside ${network.subnet}`;
		// The bridge holds its gateway only while a container is attached, so "nobody" is fine.
		const other = holders.get(network.gateway)?.find((name) => name !== network.interfaceName);
		return other ? `gateway ${network.gateway} is already the address of ${other}` : null;
	}

	/** `podman network inspect` prints the networks it knows and fails for the rest, so read both. */
	private async inspect(names: string[]): Promise<Map<string, InspectedNetwork>> {
		const result = await this.options.runner([this.options.podmanPath, 'network', 'inspect', ...names]);
		const out = new Map<string, InspectedNetwork>();
		let parsed: unknown;
		try {
			parsed = JSON.parse(result.stdout || '[]');
		} catch {
			throw new Error(`podman network inspect failed: ${result.stderr.trim() || 'unreadable output'}`);
		}
		for (const entry of Array.isArray(parsed) ? parsed : []) {
			const network = entry as Record<string, unknown>;
			const name = network.name;
			if (typeof name !== 'string' || !names.includes(name) || network.driver !== 'bridge') continue;
			const interfaceName = network.network_interface;
			// IPv4 only, like the overlay and the guard (`gatewayAddressSchema`).
			const subnet = (Array.isArray(network.subnets) ? network.subnets : []).find(
				(item: Record<string, unknown>) => typeof item?.subnet === 'string' && !item.subnet.includes(':'),
			) as Record<string, unknown> | undefined;
			if (typeof interfaceName !== 'string' || typeof subnet?.gateway !== 'string') continue;
			out.set(name, { name, interfaceName, subnet: subnet.subnet as string, gateway: subnet.gateway });
		}
		return out;
	}

	/** Every IPv4 address on this host and the interfaces holding it. Fails closed. */
	private async addressHolders(): Promise<Map<string, string[]>> {
		const result = await this.options.runner([this.options.ipPath, '-j', '-4', 'addr', 'show']);
		if (result.code !== 0) throw new Error(`ip addr failed: ${result.stderr.trim() || 'no output'}`);
		const holders = new Map<string, string[]>();
		for (const link of JSON.parse(result.stdout || '[]') as Array<{ ifname?: string; addr_info?: Array<{ local?: string }> }>)
			for (const address of link.addr_info ?? [])
				if (link.ifname && address.local) holders.set(address.local, [...(holders.get(address.local) ?? []), link.ifname]);
		return holders;
	}
}

function toInt(address: string): number {
	return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

function inSubnet(address: string, subnet: string): boolean {
	const [base, prefix] = subnet.split('/');
	const bits = Number(prefix);
	if (!base || !Number.isInteger(bits) || bits < 8 || bits > 32) return false;
	const size = 2 ** (32 - bits);
	return Math.floor(toInt(address) / size) === Math.floor(toInt(base) / size);
}
