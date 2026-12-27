import { describe, expect, test } from 'bun:test';
import { EndpointNetworks, parseEndpointNetworks } from './endpoint-networks.ts';
import { NetworkManager } from './network.ts';
import { createHandler } from './server.ts';

const network = (name: string, gateway: string, extra: Record<string, unknown> = {}) => ({
	name,
	driver: 'bridge',
	network_interface: `if-${name}`,
	subnets: [{ subnet: gateway.replace(/\d+$/, '0/24'), gateway }],
	...extra,
});

function setup(networks: Array<Record<string, unknown>>, addresses: Record<string, string[]> = {}) {
	const calls: string[][] = [];
	const ensured: string[][] = [];
	const allowed: string[] = [];
	const api = new EndpointNetworks({
		podmanPath: 'podman',
		ipPath: 'ip',
		runner: async (argv) => {
			calls.push(argv);
			if (argv[0] === 'ip')
				return {
					code: 0,
					stderr: '',
					stdout: JSON.stringify(Object.entries(addresses).map(([ifname, locals]) => ({ ifname, addr_info: locals.map((local) => ({ local })) }))),
				};
			const names = argv.slice(3);
			const found = networks.filter((item) => names.includes(item.name as string));
			return { code: found.length === names.length ? 0 : 125, stdout: JSON.stringify(found), stderr: 'network not found' };
		},
		ensure: async (names) => {
			ensured.push(names);
			for (const name of names) if (name !== 'yoal-org-broken' && !networks.some((item) => item.name === name)) networks.push(network(name, `10.89.${50 + networks.length}.1`));
		},
		allowInput: async (subnet, gateway) => {
			if (gateway === '10.89.99.1') throw new Error('ufw failed');
			allowed.push(`${subnet} ${gateway}`);
		},
	});
	return { api, calls, ensured, allowed };
}

describe('endpoint networks (D522)', () => {
	test('answers with each network’s own gateway, whether or not its bridge is up', async () => {
		const { api, ensured, allowed } = setup([network('yoal-org-a', '10.89.3.1'), network('yoal-org-b', '10.89.4.1')], {
			'if-yoal-org-a': ['10.89.3.1'],
			wg0: ['10.47.1.2'],
		});
		expect(await api.resolve(['yoal-org-a', 'yoal-org-b'])).toEqual([
			{ name: 'yoal-org-a', gateway: '10.89.3.1' },
			{ name: 'yoal-org-b', gateway: '10.89.4.1' },
		]);
		expect(ensured).toEqual([]);
		await api.resolve(['yoal-org-a']);
		expect(allowed).toEqual(['10.89.3.0/24 10.89.3.1', '10.89.4.0/24 10.89.4.1']);
	});

	test('creates a missing network and leaves out one that cannot be created', async () => {
		const { api, ensured } = setup([network('yoal-org-a', '10.89.3.1')]);
		const answer = await api.resolve(['yoal-org-a', 'yoal-org-new', 'yoal-org-broken']);
		expect(ensured).toEqual([['yoal-org-new', 'yoal-org-broken']]);
		expect(answer.map((entry) => entry.name)).toEqual(['yoal-org-a', 'yoal-org-new']);
	});

	test('never answers with an address of the overlay, an underlay or another bridge', async () => {
		const { api } = setup(
			[
				network('yoal-org-wg', '10.47.1.2'),
				network('yoal-org-lan', '192.168.1.10'),
				network('yoal-org-a', '10.89.3.1'),
				network('yoal-org-public', '203.0.113.1'),
				network('yoal-org-outside', '10.89.5.1', { subnets: [{ subnet: '10.89.6.0/24', gateway: '10.89.5.1' }] }),
				network('yoal-org-macvlan', '10.89.7.1', { driver: 'macvlan' }),
				network('yoal-org-v6', '10.89.8.1', { subnets: [{ subnet: 'fd00::/64', gateway: 'fd00::1' }] }),
				network('yoal-org-ufw', '10.89.99.1'),
			],
			{ wg0: ['10.47.1.2'], eth0: ['192.168.1.10'], podman9: ['10.89.3.1'], 'if-yoal-org-a': ['10.89.3.1'] },
		);
		for (const name of ['wg', 'lan', 'a', 'public', 'outside', 'macvlan', 'v6', 'ufw']) expect(await api.resolve([`yoal-org-${name}`])).toEqual([]);
	});

	test('takes managed network names only', async () => {
		expect(parseEndpointNetworks({ networks: ['yoal-workloads', 'yoal-org-a', 'yoal-org-a'] })).toEqual(['yoal-workloads', 'yoal-org-a']);
		for (const networks of ['yoal-org-a', ['podman'], ['--all'], ['yoal-org-a b'], ['yoal-ai-internal'], [7]])
			expect(() => parseEndpointNetworks({ networks })).toThrow();
	});

	test('the verb is a POST and 404s on a helper without it', async () => {
		const request = (method: string) =>
			new Request('http://helper/v1/endpoints/networks', { method, ...(method === 'POST' ? { body: JSON.stringify({ networks: ['yoal-org-a'] }) } : {}) });
		const { api } = setup([network('yoal-org-a', '10.89.3.1')]);
		const handler = createHandler({} as never, { version: 'test', endpointNetworks: api });
		const response = await handler(request('POST'));
		expect(await response.json()).toEqual({ ok: true, networks: [{ name: 'yoal-org-a', gateway: '10.89.3.1' }] });
		expect((await handler(request('GET'))).status).toBe(405);
		expect((await createHandler({} as never, { version: 'test' })(request('POST'))).status).toBe(404);
	});
});

describe('host firewall for the gateway', () => {
	const manager = (active: boolean, argvs: string[][]) =>
		new NetworkManager({
			runner: async (argv) => {
				argvs.push(argv);
				return { code: 0, stdout: active ? 'Status: active' : 'Status: inactive', stderr: '' };
			},
		});

	test('ufw lets a network reach the endpoint ports on its own gateway, and nothing else', async () => {
		const argvs: string[][] = [];
		expect(await manager(true, argvs).allowEndpointInput('10.89.3.0/24', '10.89.3.1')).toEqual({ backend: 'ufw' });
		expect(argvs.slice(1).map((argv) => argv.join(' '))).toEqual([
			'ufw allow from 10.89.3.0/24 to 10.89.3.1 port 21000:21999 proto tcp',
			'ufw allow from 10.89.3.0/24 to 10.89.3.1 port 23000:23999 proto tcp',
		]);
	});

	test('changes nothing without ufw, and refuses a malformed network', async () => {
		const argvs: string[][] = [];
		expect(await manager(false, argvs).allowEndpointInput('10.89.3.0/24', '10.89.3.1')).toEqual({ backend: 'none' });
		expect(argvs).toHaveLength(1);
		await expect(manager(true, []).allowEndpointInput('any', '10.89.3.1')).rejects.toThrow(/invalid container network/);
	});
});
