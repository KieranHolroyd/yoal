import { existsSync, readdirSync } from 'node:fs';
import {
	nodeCapabilities,
	AGENT_DATAPLANE_CAPABILITY,
	AGENT_OFFLINE_BOOT_CAPABILITY,
	DB_CONSUMER_DISCOVERY_CAPABILITY,
	ENDPOINTS_GATEWAY_CAPABILITY,
	ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY,
	FUNCTIONS_PYTHON_CAPABILITY,
	PROCESS_NODE_CAPABILITY,
	RELEASE_PHASE_CAPABILITY,
	WORKERD_INSTALL_DIR,
	WORKERD_PINNED_VERSION,
	INGRESS_SET_CAPABILITY,
	UPTIME_PROBE_CAPABILITY,
	HA_EPOCH_CAPABILITY,
	DB_MEMBER_SELF_FENCING_CAPABILITY,
} from '@yoal/contracts';
import { kubernetesCapabilities, readKubernetesComponent } from '../kubernetes.ts';

/**
 * The static capabilities plus `functions-python` when the warmed Pyodide cache for the pinned
 * workerd is on disk (D121), and `process-node` when the node has Node.js (D125). Checked on every heartbeat, so installing the cache later takes effect
 * without restarting the agent.
 */
export function advertisedCapabilities(
	pyodideDir: string = process.env.YOAL_PYODIDE_CACHE_DIR ?? `${WORKERD_INSTALL_DIR}/${WORKERD_PINNED_VERSION}/pyodide`,
	nodeBinary: string = process.env.YOAL_NODE_PATH ?? '/usr/local/bin/node',
	nodeCaAvailable: boolean = Bun.which('openssl') !== null,
	selfFencing: boolean = false,
): string[] {
	let python = false;
	try {
		python = existsSync(pyodideDir) && readdirSync(pyodideDir).some((name) => name.endsWith('.capnp.bin'));
	} catch {
		python = false;
	}
	const capabilities: string[] = [...nodeCapabilities];
	// This build runs release commands, honours readiness/drain/stop timeouts and reports results.
	capabilities.push(RELEASE_PHASE_CAPABILITY);
	if (python) capabilities.push(FUNCTIONS_PYTHON_CAPABILITY);
	// Node.js process apps (D125) need the pinned node the installer links onto every unit's PATH.
	if (existsSync(nodeBinary)) capabilities.push(PROCESS_NODE_CAPABILITY);
	// The optional Kubernetes component (docs/KUBERNETES.md K2): only while its marker says it works.
	capabilities.push(...kubernetesCapabilities(readKubernetesComponent()));
	// HA-PLAN H24: gateway listeners, AddHost, read endpoints and install-CA trust. The forwarder
	// and helper verbs ship in this build; the CSR needs openssl, as the C2 identity already does.
	// D522: the same on each organisation's network; the heartbeat says which networks work.
	if (nodeCaAvailable) capabilities.push(ENDPOINTS_GATEWAY_CAPABILITY, ENDPOINTS_GATEWAY_NETWORKS_CAPABILITY);
	// This build serves the full edge payload and the health endpoint (W6/W8).
	capabilities.push(INGRESS_SET_CAPABILITY);
	// D424: runs the uptime checks the control plane places on this node.
	capabilities.push(UPTIME_PROBE_CAPABILITY);
	// W9: holds the control address list in `control`, persists the epoch and refuses a lower one.
	capabilities.push(HA_EPOCH_CAPABILITY);
	// HA-PLANES H30/H31/H32: isolated yoal-dataplane, cold-boot cache, and autonomous consumer discovery.
	capabilities.push(AGENT_DATAPLANE_CAPABILITY, AGENT_OFFLINE_BOOT_CAPABILITY, DB_CONSUMER_DISCOVERY_CAPABILITY);
	// W11: advertise self-fencing only when this process really has an arbiter transport and a peer
	// channel. Report-only builds must not claim it, or the control plane would arm `auto` (F1).
	if (selfFencing) capabilities.push(DB_MEMBER_SELF_FENCING_CAPABILITY);
	return capabilities;
}
