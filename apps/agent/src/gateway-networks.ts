import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { CONTAINER_GATEWAY_ADDRESS, workloadNetworkName, type DesiredState, type WorkloadDesired } from '@yoal/contracts';
import { isPrivateIpv4 } from './endpoints.ts';

/**
 * The endpoint gateway on per-organisation container networks (HA-PLAN H24, D522).
 *
 * Desired state names networks, never addresses: Podman picks each network's subnet, so only this
 * node knows where a container finds its gateway. Once per converge the helper turns the requested
 * names into verified gateway addresses; this class then fills them into the endpoints the
 * forwarder binds and the hosts containers resolve, and says in the heartbeat which networks work.
 * The control plane sends an app through the gateway only after that report, so a network this node
 * cannot serve leaves its apps on the direct route.
 */

/** The answer of the helper's `/v1/endpoints/networks`. */
export interface GatewayNetwork {
	name: string;
	gateway: string;
}

/** An unchanged, complete answer is reused this long; it only changes when a network is recreated. */
const FRESH_MS = 5 * 60_000;
/** How soon an incomplete answer is asked for again when no desired state arrives. */
const RETRY_MS = 5 * 60_000;
/** The same after no answer at all: the helper is usually back within seconds. */
const FAILED_RETRY_MS = 15_000;

export class GatewayNetworks {
	/** Verified gateway by network name, for the networks last requested. */
	private gateways = new Map<string, string>();
	private requested: string[] = [];
	private checkedAt: number | null = null;
	/** False until the helper has answered in this process: nothing is reported before that. */
	private known = false;
	/** The last look got no answer; the gateways in hand are from an earlier one. */
	private failed = false;
	private filled: { source: DesiredState; gateways: Map<string, string>; result: DesiredState } | null = null;

	constructor(
		private readonly options: {
			/** Null when the helper predates the verb. */
			resolve: (names: string[]) => Promise<GatewayNetwork[] | null>;
			/** Keeps the last answer, so an agent that starts before its helper breaks no running app. */
			statePath?: string;
			log?: (level: 'info' | 'warn', message: string) => void;
			now?: () => number;
		},
	) {
		if (!options.statePath) return;
		try {
			const stored = JSON.parse(readFileSync(options.statePath, 'utf8')) as { networks?: GatewayNetwork[] };
			for (const { name, gateway } of stored.networks ?? []) if (isPrivateIpv4(gateway)) this.gateways.set(name, gateway);
		} catch {
			// No answer stored yet, or an unreadable one: the helper is asked anyway.
		}
	}

	/**
	 * Look up the requested networks. `guarded` says the endpoint guard is in place; without it no
	 * address is used, because every bridge could reach it. Returns whether the report changed.
	 */
	async refresh(requested: readonly string[], guarded: boolean): Promise<boolean> {
		const names = [...new Set(requested)].sort();
		const now = (this.options.now ?? Date.now)();
		const same = names.join() === this.requested.join();
		if (same && this.known && !this.incomplete() && this.checkedAt !== null && now - this.checkedAt < FRESH_MS) return false;
		const before = JSON.stringify(this.report());
		this.requested = names;
		this.checkedAt = now;
		try {
			if (!guarded && names.length > 0) throw new Error('the endpoint guard is not in place');
			const answer = names.length > 0 ? await this.options.resolve(names) : [];
			if (answer === null) this.options.log?.('warn', 'This helper cannot look up container networks; containers keep the direct route to their databases until it is updated.');
			const next = new Map<string, string>();
			for (const { name, gateway } of answer ?? []) if (names.includes(name) && isPrivateIpv4(gateway)) next.set(name, gateway);
			return this.settle(next, before);
		} catch (error) {
			// A helper that is restarting must not move running apps: keep the last answer.
			this.options.log?.('warn', `Could not look up container networks: ${error instanceof Error ? error.message : String(error)}`);
			this.failed = true;
			this.gateways = new Map([...this.gateways].filter(([name]) => names.includes(name)));
			return JSON.stringify(this.report()) !== before;
		}
	}

	private settle(next: Map<string, string>, before: string): boolean {
		const changed = JSON.stringify([...next].sort()) !== JSON.stringify([...this.gateways].sort());
		this.known = true;
		this.failed = false;
		if (changed) {
			this.gateways = next;
			this.persist();
		}
		return JSON.stringify(this.report()) !== before;
	}

	private persist(): void {
		const path = this.options.statePath;
		if (!path) return;
		try {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(`${path}.tmp`, JSON.stringify({ networks: [...this.gateways].map(([name, gateway]) => ({ name, gateway })) }), { mode: 0o640 });
			renameSync(`${path}.tmp`, path);
		} catch (error) {
			this.options.log?.('warn', `Could not store container network gateways: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	private incomplete(): boolean {
		return this.failed || this.gateways.size < this.requested.length;
	}

	/** Whether a network is still not served and due another try. */
	retryDue(now = (this.options.now ?? Date.now)()): boolean {
		return this.incomplete() && this.checkedAt !== null && now - this.checkedAt >= (this.failed ? FAILED_RETRY_MS : RETRY_MS);
	}

	/** The networks served, for the heartbeat; undefined until the first answer. */
	report(): string[] | undefined {
		return this.known ? [...this.gateways.keys()].sort() : undefined;
	}

	/** The only container gateway addresses the forwarder may bind. */
	addresses(): string[] {
		return [...new Set(this.gateways.values())].sort();
	}

	/** Desired state with every network name turned into this node's address for it. */
	fill(state: DesiredState): DesiredState {
		if (this.filled?.source === state && this.filled.gateways === this.gateways) return this.filled.result;
		const result = fillGatewayAddresses(state, this.gateways);
		this.filled = { source: state, gateways: this.gateways, result };
		return result;
	}
}

/**
 * Endpoints get the gateway address to listen on and workloads the `addHosts` that point at it. A
 * network without an address keeps the fixed address sent beside it, if any; a workload with neither
 * keeps `gatewayHosts`, which `assertGatewayHosts` refuses to start.
 */
export function fillGatewayAddresses(state: DesiredState, gateways: ReadonlyMap<string, string>): DesiredState {
	const endpoint = <T extends { gatewayNetwork?: string; gatewayAddress?: string }>(item: T): T => {
		if (item.gatewayNetwork === undefined) return item;
		const { gatewayNetwork, ...rest } = item;
		const address = gateways.get(gatewayNetwork);
		return (address ? { ...rest, gatewayAddress: address } : rest) as T;
	};
	return {
		...state,
		serviceEndpoints: state.serviceEndpoints.map(endpoint),
		...(state.readEndpoints ? { readEndpoints: state.readEndpoints.map(endpoint) } : {}),
		workloads: state.workloads.map((workload) => {
			if (workload.gatewayHosts === undefined) return workload;
			const { gatewayHosts, ...rest } = workload;
			const address = gateways.get(workloadNetworkName(workload));
			if (address) return { ...rest, addHosts: gatewayHosts.map((host) => ({ host, address })) };
			return workload.addHosts ? rest : workload;
		}),
	};
}

/** Refuse to start a container whose database host has no address here: it could only fail to connect. */
export function assertGatewayHosts(workload: WorkloadDesired): void {
	if (!workload.gatewayHosts?.length) return;
	throw new Error(
		`the endpoint gateway is not available on container network ${workloadNetworkName(workload)}, so ${workload.gatewayHosts.join(', ')} cannot be reached from it`,
	);
}

/**
 * `addHosts` as part of a workload's fingerprint: a network recreated on another subnet must
 * re-render its containers. The fixed address stays out, so an agent update restarts nothing.
 */
export function addHostsFingerprint(workload: WorkloadDesired): Pick<WorkloadDesired, 'addHosts'> {
	return workload.addHosts?.some((entry) => entry.address !== CONTAINER_GATEWAY_ADDRESS) ? { addHosts: workload.addHosts } : {};
}
