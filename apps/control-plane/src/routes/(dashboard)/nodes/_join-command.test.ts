import { describe, expect, test } from 'bun:test';
import { renderJoinCommand } from './_join-command.ts';

const base = {
	origin: 'https://control.example',
	hasEdge: true,
	token: 'tok_abcdefghijklmnopqrstuvwxyz',
	roles: [] as const,
	zone: null,
	name: 'worker-1',
	address: null
};

describe('join command (D453)', () => {
	test('the token goes in on stdin, never as an argument', () => {
		for (const networkMode of ['yoal', 'external'] as const) {
			const command = renderJoinCommand({ ...base, networkMode });
			expect(command).toContain(`printf '%s\\n' '${base.token}' | sudo`);
			expect(command).not.toContain('\n');
			expect(command).toContain('--token-file -');
			expect(command).not.toContain('--token ');
		}
	});

	test('the address field fills --public-address; blank leaves a placeholder', () => {
		expect(renderJoinCommand({ ...base, networkMode: 'external', address: '10.0.0.5:7443' })).toContain('--public-address 10.0.0.5:7443');
		expect(renderJoinCommand({ ...base, networkMode: 'external' })).toContain('--public-address <address>:<port>');
	});

	test("on Yoal's network node.sh is saved first and takes the endpoint, zone and roles", () => {
		expect(renderJoinCommand({ ...base, networkMode: 'yoal', address: 'box.example:51820', zone: 'home', roles: ['compute', 'data'] })).toBe(
			"curl -fsSL https://control.example/install/node.sh -o yoal-node.sh && printf '%s\\n' 'tok_abcdefghijklmnopqrstuvwxyz' | sudo sh yoal-node.sh --token-file - --name worker-1 --endpoint box.example:51820 --zone home --roles compute,data"
		);
	});

	test('the first machine becomes the edge and takes no flags', () => {
		expect(renderJoinCommand({ ...base, hasEdge: false, networkMode: 'external', zone: 'home' })).toBe(
			"printf '%s\\n' 'tok_abcdefghijklmnopqrstuvwxyz' | sudo yoal-agent join https://control.example --token-file - --name edge"
		);
	});
});
