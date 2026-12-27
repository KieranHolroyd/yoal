import {
	AGENT_DATAPLANE_CAPABILITY,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	HA_EPOCH_CAPABILITY,
	INGRESS_SET_CAPABILITY,
	OBJECT_STORE_KINDS_CAPABILITY,
	RELEASE_PHASE_CAPABILITY,
	type DesiredState,
	type FeatureFlags,
	type ObjectStoreTargetKind,
} from '@yoal/contracts';
import { featureEnabled, type CoreConfig } from './config.ts';
import { parseJson } from './util.ts';

/**
 * Mixed-version safety for HA Wave 1 (HA-PLAN §9 "Mixed versions", CLUSTERING §13.7).
 *
 * The control plane renders a new desired-state field only to a node that advertises the
 * capability for it. An older agent drops unknown keys, so most fields would be ignored anyway,
 * but silently: a node that ignores `drainSeconds` stops a copy without draining it, one that
 * ignores `gatewayAddress` leaves a container with nothing to dial. Stripping here makes "the node
 * cannot do this" visible to the planner instead of hoping.
 *
 * Every desired-state builder calls `gateDesiredState` last, with the node's stored capabilities
 * and `featureFlagsForGate(ctx.config)`.
 * A state with none of the gated fields comes back as the same object, so single-node and
 * flags-off installs render byte-for-byte what they did. Placement and enablement call
 * `nodesMissingCapability` first and refuse with the node's name (§13.7 rules 2 and 3); this
 * function is the backstop, not the plan.
 */

/** The capabilities a node stored from its last heartbeat. An empty list means unknown. */
export function nodeCapabilityList(capabilitiesJson: string | null | undefined): string[] {
	const parsed = parseJson<unknown>(capabilitiesJson ?? null, []);
	return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
}

export function nodeHasCapability(node: { capabilitiesJson: string | null }, capability: string): boolean {
	return nodeCapabilityList(node.capabilitiesJson).includes(capability);
}

/** The nodes in `nodes` that lack `capability`, for a refusal that names them (§13.7 rule 2). */
export function nodesMissingCapability<Node extends { id: string; name: string; capabilitiesJson: string | null }>(
	nodes: readonly Node[],
	capability: string,
): Node[] {
	return nodes.filter((node) => !nodeHasCapability(node, capability));
}

/** A refusal for enabling a feature while involved nodes lack its capability, or null. */
export function missingCapabilityMessage(
	feature: string,
	capability: string,
	missing: readonly { name: string }[],
): string | null {
	if (missing.length === 0) return null;
	const names = missing.map((node) => node.name).join(', ');
	return `${feature} needs every involved node to run an agent with "${capability}"; update ${names} first.`;
}

/**
 * Whether a node may be handed an object-store target of `kind` (a PITR repository, a Litestream
 * replica). `s3` needs nothing; `azure` and `gcs` need `object-store-kinds`.
 */
export function objectStoreKindAllowed(capabilities: readonly string[], kind: ObjectStoreTargetKind): boolean {
	return kind === 's3' || capabilities.includes(OBJECT_STORE_KINDS_CAPABILITY);
}

type Workload = DesiredState['workloads'][number];
type Route = DesiredState['routes'][number];
type Endpoint = DesiredState['serviceEndpoints'][number];
type Provider = DesiredState['serviceProviders'][number];

function stripWorkload(workload: Workload, gateway: boolean, networks: boolean, release: boolean): Workload {
	let next = workload;
	if (!networks && next.gatewayHosts !== undefined) {
		const { gatewayHosts: _gatewayHosts, ...rest } = next;
		next = rest;
	}
	if (!gateway && next.addHosts !== undefined) {
		const { addHosts: _addHosts, ...rest } = next;
		next = rest;
	}
	if (!release && (next.readinessPath !== undefined || next.drainSeconds !== undefined || next.stopTimeoutSeconds !== undefined)) {
		const { readinessPath: _readiness, drainSeconds: _drain, stopTimeoutSeconds: _stop, ...rest } = next;
		next = rest;
	}
	return next;
}

function stripRoute(route: Route): Route {
	if (route.readinessPath === undefined) return route;
	const { readinessPath: _readiness, ...rest } = route;
	return rest;
}

function stripEndpoint(endpoint: Endpoint): Endpoint {
	if (endpoint.role === undefined && endpoint.gatewayAddress === undefined && endpoint.trust === undefined && endpoint.version === undefined)
		return endpoint;
	const { role: _role, gatewayAddress: _gateway, trust: _trust, version: _version, ...rest } = endpoint;
	return rest;
}

function stripGatewayNetwork<T extends { gatewayNetwork?: string }>(endpoint: T): T {
	if (endpoint.gatewayNetwork === undefined) return endpoint;
	const { gatewayNetwork: _network, ...rest } = endpoint;
	return rest as T;
}

function stripProvider(provider: Provider): Provider {
	if (provider.clientAuth === undefined && provider.allowedClientNodeIds === undefined) return provider;
	const { clientAuth: _auth, allowedClientNodeIds: _ids, ...rest } = provider;
	return rest;
}

function mapIfChanged<T>(items: T[], fn: (item: T) => T): T[] {
	let changed = false;
	const next = items.map((item) => {
		const mapped = fn(item);
		if (mapped !== item) changed = true;
		return mapped;
	});
	return changed ? next : items;
}

/** The flags `gateDesiredState` reads; `featureFlagsForGate(config)` builds it from a core config. */
export type CapabilityGateFlags = Pick<FeatureFlags, 'ENDPOINTS_GATEWAY' | 'RELEASE_PHASE'> & {
	/** Optional so Wave 1 tests written before W6 keep their literal shape; absent means off. */
	INGRESS_SET?: boolean;
	/** Optional for the same reason: absent means CONTROL_STANDBY is off. */
	CONTROL_STANDBY?: boolean;
	/** Optional: absent means AGENT_DATAPLANE is off. */
	AGENT_DATAPLANE?: boolean;
};

export function featureFlagsForGate(config: Pick<CoreConfig, 'features'>): CapabilityGateFlags {
	return {
		ENDPOINTS_GATEWAY: featureEnabled(config, 'ENDPOINTS_GATEWAY'),
		RELEASE_PHASE: featureEnabled(config, 'RELEASE_PHASE'),
		INGRESS_SET: featureEnabled(config, 'INGRESS_SET'),
		CONTROL_STANDBY: featureEnabled(config, 'CONTROL_STANDBY'),
		AGENT_DATAPLANE: featureEnabled(config, 'AGENT_DATAPLANE'),
	};
}

/**
 * Remove every HA Wave 1 field the node may not act on. A group is kept only when its flag is on
 * AND the node declares its capability; with the flag off it is stripped for every node, so a
 * value stored while the flag was on, or a builder that forgot a check, never reaches an agent:
 * - without `ENDPOINTS_GATEWAY` and `endpoints-gateway`: `readEndpoints`, `nodeTrust`, `workloads[].addHosts`,
 *   `serviceEndpoints[].role|gatewayAddress|trust|version` (non-primary entries are dropped),
 *   `serviceProviders[].clientAuth|allowedClientNodeIds`;
 * - without those and `endpoints-gateway-networks`: `gatewayNetworks`, `workloads[].gatewayHosts`,
 *   `serviceEndpoints[].gatewayNetwork`, `readEndpoints[].gatewayNetwork`;
 * - without `RELEASE_PHASE` and `release-phase`: `releaseCommands`, `imagePrePulls`, `workloads[].readinessPath|drainSeconds|
 *   stopTimeoutSeconds`, `routes[].readinessPath`;
 * - without `INGRESS_SET` and `ingress-set`: `ingress` (listeners, TLS, platform route).
 * Returns `state` itself when nothing was removed.
 */
export function gateDesiredState(state: DesiredState, capabilities: readonly string[], flags: CapabilityGateFlags): DesiredState {
	const gateway = flags.ENDPOINTS_GATEWAY && capabilities.includes(ENDPOINTS_GATEWAY_CAPABILITY);
	const networks = gateway && capabilities.includes(ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY);
	const release = flags.RELEASE_PHASE && capabilities.includes(RELEASE_PHASE_CAPABILITY);
	const ingress = Boolean(flags.INGRESS_SET) && capabilities.includes(INGRESS_SET_CAPABILITY);
	const control = Boolean(flags.CONTROL_STANDBY) && capabilities.includes(HA_EPOCH_CAPABILITY);
	const dataplane = Boolean(flags.AGENT_DATAPLANE) && capabilities.includes(AGENT_DATAPLANE_CAPABILITY);
	if (gateway && networks && release && ingress && control && dataplane) return state;
	let next: DesiredState = state;
	const set = <K extends keyof DesiredState>(key: K, value: DesiredState[K]) => {
		if (value !== next[key]) next = { ...next, [key]: value };
	};
	if (!dataplane && next.agentPlane !== undefined) {
		const { agentPlane: _agentPlane, ...rest } = next;
		next = rest;
	}
	if (!control && next.control !== undefined) {
		const { control: _control, ...rest } = next;
		next = rest;
	}
	// An agent without `ha-epoch` must not receive the W9 upstream list either: its strict ingress
	// schema would reject the payload. Older installs keep the single `platform` relay.
	if (!control && next.ingress?.platformUpstreams !== undefined) {
		const { platformUpstreams: _upstreams, ...ingress } = next.ingress;
		next = { ...next, ingress };
	}
	if (!ingress && next.ingress !== undefined) {
		const { ingress: _ingress, ...rest } = next;
		next = rest;
	}
	if (!gateway) {
		if (next.readEndpoints !== undefined || next.nodeTrust !== undefined) {
			const { readEndpoints: _read, nodeTrust: _trust, ...rest } = next;
			next = rest;
		}
		// A `pool` (or any non-primary) endpoint exists only under the gateway: drop it rather than
		// strip its role, which would turn it into a primary forwarder to the pooler.
		const primaries = next.serviceEndpoints.filter((endpoint) => endpoint.role === undefined || endpoint.role === 'primary');
		set('serviceEndpoints', mapIfChanged(primaries.length === next.serviceEndpoints.length ? next.serviceEndpoints : primaries, stripEndpoint));
		set('serviceProviders', mapIfChanged(next.serviceProviders, stripProvider));
	}
	if (!networks) {
		if (next.gatewayNetworks !== undefined) {
			const { gatewayNetworks: _networks, ...rest } = next;
			next = rest;
		}
		set('serviceEndpoints', mapIfChanged(next.serviceEndpoints, stripGatewayNetwork));
		if (next.readEndpoints) set('readEndpoints', mapIfChanged(next.readEndpoints, stripGatewayNetwork));
	}
	if (!release) {
		if (next.releaseCommands !== undefined || next.imagePrePulls !== undefined) {
			const { releaseCommands: _commands, imagePrePulls: _pulls, ...rest } = next;
			next = rest;
		}
		set('routes', mapIfChanged(next.routes, stripRoute));
	}
	set('workloads', mapIfChanged(next.workloads, (workload) => stripWorkload(workload, gateway, networks, release)));
	return next;
}
