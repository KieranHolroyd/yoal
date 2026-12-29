import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { MCP_CLIENT_KINDS, MCP_TEST_PROMPT, mcpClients, mcpTextParts } from './mcp-clients.ts';

const URL_EXAMPLE = 'https://control.example.com/mcp';
const clients = mcpClients(URL_EXAMPLE);
const docs = readFileSync(
	new URL('../../../../packages/docs/content/clients/connect-an-ai.md', import.meta.url),
	'utf8'
);

/** One client's part of the docs page: from its heading to the next one. */
function docsSection(name: string): string {
	const start = docs.search(new RegExp(`^#{2,3} ${name}$`, 'm'));
	if (start < 0) return '';
	const rest = docs.slice(start + 4);
	const end = rest.search(/^#{2,3} /m);
	return end < 0 ? rest : rest.slice(0, end);
}

describe('the setup guides', () => {
	test('every client has its own id, a listed kind, and steps', () => {
		expect(new Set(clients.map((client) => client.id)).size).toBe(clients.length);
		const kinds = MCP_CLIENT_KINDS.map((group) => group.kind);
		for (const client of clients) {
			expect(kinds).toContain(client.kind);
			expect(client.steps.length).toBeGreaterThan(0);
		}
		for (const kind of kinds) expect(clients.some((client) => client.kind === kind)).toBe(true);
	});

	test('every client shows the address it was given, and no example address', () => {
		for (const client of mcpClients('https://yoal.test/mcp')) {
			const text = JSON.stringify(client.steps);
			expect(text).toContain('https://yoal.test/mcp');
			expect(text).not.toContain('example.com');
		}
	});

	test.each(clients.map((client) => [client.name, client] as const))(
		'%s is on the docs page with the same commands and files',
		(name, client) => {
			const section = docsSection(name);
			expect(section).not.toBe('');
			// The docs indent JSON with two spaces, as the guides do.
			for (const step of client.steps)
				if (step.code) expect(section + shared).toContain(step.code.value);
		}
	);

	test('the docs page asks the same first question', () => {
		expect(docs).toContain(MCP_TEST_PROMPT);
	});
});

/** A bare address is said once at the top for the clients whose section does not repeat it. */
const shared = docs.slice(0, docs.indexOf('## Chat apps'));

describe('install links', () => {
	const link = (id: string) => clients.find((client) => client.id === id)!.install!.href;

	test('VS Code gets the server as URL-encoded JSON', () => {
		const [scheme, config] = link('vscode').split('?');
		expect(scheme).toBe('vscode:mcp/install');
		expect(JSON.parse(decodeURIComponent(config!))).toEqual({
			name: 'yoal',
			type: 'http',
			url: URL_EXAMPLE
		});
	});

	test('Grok Build gets the name, and the server as base64 JSON', () => {
		const url = new URL(link('grok-build'));
		expect(url.protocol).toBe('cursor:');
		expect(url.searchParams.get('name')).toBe('yoal');
		expect(JSON.parse(atob(url.searchParams.get('config')!))).toEqual({ url: URL_EXAMPLE });
	});
});

test('step text splits into labels, code and plain words', () => {
	expect(mcpTextParts('Select **Add**, then run `/mcp`.')).toEqual([
		{ kind: 'text', value: 'Select ' },
		{ kind: 'bold', value: 'Add' },
		{ kind: 'text', value: ', then run ' },
		{ kind: 'code', value: '/mcp' },
		{ kind: 'text', value: '.' }
	]);
});
