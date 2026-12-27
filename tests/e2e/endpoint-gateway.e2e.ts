/**
 * The endpoint gateway on real per-organisation Podman networks (HA-PLAN H24, D522).
 *
 * Runs the helper's real network lookup and endpoint guard and the agent's real gateway map and
 * forwarder against real Podman, netavark and nftables, inside one privileged Debian container, and
 * asserts with real containers on real bridges:
 *   - a container reaches its database's primary, pool and read ports by name through the gateway
 *     of its own organisation's network, also when its network had no container before it started;
 *   - nothing on another organisation's network, or on the shared one, reaches those ports;
 *   - an organisation's gateway does not serve another organisation's endpoints;
 *   - the listeners survive their bridge going away and coming back;
 *   - a gateway address that belongs to another interface is refused;
 *   - with ufw dropping container-to-host traffic, the endpoint ports still open.
 *
 * Needs Docker with privileged containers. Not covered: systemd and Quadlet (networks are made with
 * `podman network create`), and firewalld.
 *
 *   bun tests/e2e/endpoint-gateway.e2e.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { desiredStateSchema, type DesiredState } from '../../packages/contracts/src/index.ts';
import { ServiceForwarder } from '../../apps/agent/src/endpoints.ts';
import { GatewayNetworks } from '../../apps/agent/src/gateway-networks.ts';
import { EndpointNetworks } from '../../apps/helper/src/endpoint-networks.ts';
import { NetworkManager } from '../../apps/helper/src/network.ts';
import { defaultRunner } from '../../apps/helper/src/wireguard.ts';

const IMAGE = 'yoal-endpoint-gateway-e2e';
const DOCKERFILE = `FROM debian:13
RUN apt-get update -q && apt-get install -y -q --no-install-recommends podman netavark aardvark-dns nftables iptables iproute2 crun ufw busybox-static ca-certificates >/dev/null
COPY --from=oven/bun:1.4.4 /usr/local/bin/bun /usr/local/bin/bun
RUN mkdir -p /etc/containers \\
 && printf '[containers]\\ncgroups="disabled"\\n[engine]\\ncgroup_manager="cgroupfs"\\nevents_logger="file"\\n[network]\\nfirewall_driver="nftables"\\n' > /etc/containers/containers.conf \\
 && printf '[storage]\\ndriver="vfs"\\nrunroot="/run/containers/storage"\\ngraphroot="/var/lib/containers/storage"\\n' > /etc/containers/storage.conf
`;

async function outer(): Promise<number> {
	const docker = (args: string[], stdin?: string) =>
		Bun.spawn(['docker', ...args], { stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'inherit', stderr: 'inherit' }).exited;
	if ((await docker(['build', '-q', '-t', IMAGE, '-'], DOCKERFILE)) !== 0) return 1;
	const repo = resolve(import.meta.dir, '../..');
	return docker(['run', '--rm', '--privileged', '--tmpfs', '/var/lib/containers', '--tmpfs', '/run', '-v', `${repo}:/repo:ro`, '-w', '/repo', IMAGE, 'bun', 'tests/e2e/endpoint-gateway.e2e.ts', '--inside']);
}

const A = 'yoal-org-a';
const B = 'yoal-org-b';
const LATE = 'yoal-org-late';
const SHARED = 'yoal-workloads';
/** Primary, pool and read port of one organisation's database, and the name its apps use. */
const DATABASES = [
	{ network: A, host: 'db-a', ports: [21_000, 21_001, 23_000] },
	{ network: B, host: 'db-b', ports: [21_002, 21_003, 23_001] },
	{ network: LATE, host: 'db-late', ports: [21_004, 21_005, 23_002] },
];

let failed = 0;
function check(name: string, ok: boolean, detail = ''): void {
	if (!ok) failed += 1;
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${!ok && detail ? `: ${detail}` : ''}`);
}

async function run(...cmd: string[]): Promise<string> {
	const result = await defaultRunner(cmd);
	if (result.code !== 0) throw new Error(`${cmd.join(' ')}: ${result.stderr.trim()}`);
	return result.stdout.trim();
}

/**
 * What a container gets back from `host:port`: the database's name, or '' when it cannot connect.
 * Its input stays open, as a database client's does: the forwarder ends a half-closed connection.
 */
async function ask(container: string, host: string, port: number): Promise<string> {
	const result = await defaultRunner(['podman', 'exec', container, 'sh', '-c', `sleep 1 | nc -w 2 ${host} ${port}`]);
	return result.code === 0 ? result.stdout.trim() : '';
}

const start = (name: string, network: string, hosts: Array<{ host: string; address: string }> = []) =>
	run('podman', 'run', '-d', '--name', name, '--network', network, ...hosts.flatMap(({ host, address }) => ['--add-host', `${host}:${address}`]), 'localhost/probe', 'sleep', '600');

/** Desired state as the control plane sends it: networks and hosts by name, no address anywhere. */
function desired(upstreams: Map<string, number>): DesiredState {
	return desiredStateSchema.parse({
		version: 1, nodeId: 'nod_1', agentVersion: '0.1.0', generatedAt: '2026-12-27T00:00:00Z', contentDomain: 'sites.test',
		platformOrigin: 'https://control.test', releases: [], routes: [],
		gatewayNetworks: DATABASES.map((db) => db.network),
		workloads: DATABASES.map((db, index) => ({
			id: `wld_${index}`, projectId: `prj_${index}`, projectSlug: 'web', deploymentId: `dep_${index}`, orgId: `org_${index}`, networkName: db.network,
			runtime: 'container', status: 'running', release: null, image: 'localhost/probe', upstream: `127.0.0.1:${3000 + index}`, memoryMb: 64, cpus: 1,
			port: 3000 + index, healthPath: '/', socketActivation: false, activationVersion: 'a'.repeat(64), env: {}, secrets: [], dataSizeMb: null, gatewayHosts: [db.host],
		})),
		serviceEndpoints: DATABASES.flatMap((db) =>
			(['primary', 'pool'] as const).map((role, index) => ({
				id: `sve_${db.ports[index]}`, kind: 'database', serviceId: db.host, localPort: db.ports[index], role, version: 1, gatewayNetwork: db.network,
				upstream: { nodeId: 'nod_1', address: '127.0.0.1', port: upstreams.get(db.host) },
			})),
		),
		readEndpoints: DATABASES.map((db) => ({
			id: `sve_${db.ports[2]}`, kind: 'database', serviceId: db.host, role: 'read', localPort: db.ports[2], gatewayNetwork: db.network,
			upstreams: [{ nodeId: 'nod_1', address: '127.0.0.1', port: upstreams.get(db.host) }],
		})),
	});
}

async function inside(): Promise<number> {
	const root = '/tmp/probe';
	mkdirSync(join(root, 'bin'), { recursive: true });
	mkdirSync(join(root, 'etc'));
	await run('sh', '-c', `cp /bin/busybox ${root}/bin/ && for a in sh sleep nc; do ln -s busybox ${root}/bin/$a; done && tar -C ${root} -c . | podman import -q - localhost/probe`);
	const ensure = async (names: string[]) => {
		for (const name of names) await run('podman', 'network', 'create', '--ignore', name);
	};
	// The shared network first, so it takes the fixed address like it does on a new node.
	await ensure([SHARED, A, B]);

	// Each database is a loopback listener that says its own name.
	const upstreams = new Map<string, number>();
	for (const { host } of DATABASES) {
		const server = createServer((socket) => void socket.on('error', () => undefined).end(`${host}\n`));
		await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
		upstreams.set(host, (server.address() as { port: number }).port);
	}

	const log = (level: string, message: string) => console.log(`     [${level}] ${message}`);
	const firewall = new NetworkManager({ paths: { configPath: '/tmp/nft/yoal.nft', nftPath: '/usr/sbin/nft', ufwPath: '/usr/sbin/ufw' } });
	const helper = () =>
		new EndpointNetworks({
			podmanPath: '/usr/bin/podman', ipPath: '/usr/sbin/ip', runner: defaultRunner, ensure, log,
			allowInput: async (subnet, gateway) => void (await firewall.allowEndpointInput(subnet, gateway)),
		});
	await firewall.applyEndpointGuard();

	const networks = new GatewayNetworks({ resolve: (names) => helper().resolve(names), log });
	const forwarder = new ServiceForwarder({ log });
	const state = desired(upstreams);
	await networks.refresh(state.gatewayNetworks ?? [], true);
	const filled = networks.fill(state);
	forwarder.converge(filled.serviceEndpoints, filled.serviceProviders ?? [], { readEndpoints: filled.readEndpoints, gatewayAllowed: true, gateways: networks.addresses() });
	check('the node reports every requested network', networks.report()?.join() === [A, B, LATE].join(), JSON.stringify(networks.report()));

	const hosts = (network: string) => filled.workloads.find((workload) => workload.networkName === network)?.addHosts ?? [];
	const gateway = (network: string) => hosts(network)[0]?.address ?? 'none';
	await Promise.all([start('a', A, hosts(A)), start('b', B, hosts(B)), start('shared', SHARED)]);
	await Bun.sleep(1_000); // longer than the forwarder's bind retry

	const own = async (container: string, db: (typeof DATABASES)[number], label = '') => {
		const answers = await Promise.all(db.ports.map((port) => ask(container, db.host, port)));
		check(`${container} reaches ${db.host} on its primary, pool and read ports${label}`, answers.every((answer) => answer === db.host), JSON.stringify(answers));
	};
	const [a, b, late] = DATABASES as [(typeof DATABASES)[number], (typeof DATABASES)[number], (typeof DATABASES)[number]];
	await Promise.all([own('a', a), own('b', b)]);

	const blocked = async (container: string, address: string, ports: number[], label: string) => {
		const answers = await Promise.all(ports.map((port) => ask(container, address, port)));
		check(label, address !== 'none' && answers.every((answer) => answer === ''), `${address} ${JSON.stringify(answers)}`);
	};
	await Promise.all([
		blocked('b', gateway(A), a.ports, 'b cannot reach a’s endpoints on a’s gateway'),
		blocked('a', gateway(B), b.ports, 'a cannot reach b’s endpoints on b’s gateway'),
		blocked('a', gateway(A), b.ports, 'a’s own gateway does not serve b’s endpoints'),
		blocked('shared', gateway(A), a.ports, 'the shared network cannot reach a’s endpoints'),
		blocked('a', '10.89.0.1', a.ports, 'the fixed address of the shared network is no route for a (the original fault)'),
	]);

	await start('late', LATE, hosts(LATE));
	await Bun.sleep(1_000);
	await own('late', late, ', on a network that was empty when the listeners were made');

	await run('podman', 'rm', '-f', '-t', '0', 'a');
	check('a’s bridge is gone without its container', !(await run('ip', '-4', '-o', 'addr')).includes(` ${gateway(A)}/`));
	await start('a', A, hosts(A));
	await Bun.sleep(1_000);
	await own('a', a, ' after its bridge went away and came back');

	// An address that something else on the host holds is not this network's gateway to give out.
	await run('podman', 'network', 'create', '--subnet', '10.99.0.0/24', 'yoal-org-taken');
	await run('ip', 'link', 'add', 'underlay0', 'type', 'dummy');
	await run('ip', 'addr', 'add', '10.99.0.1/24', 'dev', 'underlay0');
	check('a gateway address held by another interface is refused', (await helper().resolve(['yoal-org-taken'])).length === 0);

	// ufw drops container-to-host traffic unless told otherwise.
	writeFileSync('/etc/default/ufw', (await Bun.file('/etc/default/ufw').text()).replace('IPV6=yes', 'IPV6=no'));
	const ufw = await defaultRunner(['ufw', '--force', 'enable']);
	if (ufw.code !== 0) console.log(`skip ufw: this kernel cannot run it (${ufw.stderr.trim().split('\n')[0]})`);
	else {
		await blocked('a', gateway(A), a.ports, 'ufw drops the endpoint ports before the helper opens them');
		await helper().resolve([A]);
		await own('a', a, ' with ufw active');
		await blocked('b', gateway(A), a.ports, 'b still cannot reach a’s endpoints with ufw active');
	}
	forwarder.close?.();
	console.log(failed === 0 ? '\nAll checks passed.' : `\n${failed} check(s) failed.`);
	return failed === 0 ? 0 : 1;
}

process.exit(process.argv.includes('--inside') ? await inside() : await outer());
