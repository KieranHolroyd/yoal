import { afterEach, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JoinError, joinNode, nodeFilePath, parseJoinArgs, type FetchLike } from './join.ts';

const TOKEN = 'j'.repeat(32);
const directories: string[] = [];

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), 'yoal-agent-join-'));
	directories.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('joinNode', () => {
	test('posts the join request, writes node.json atomically with mode 0600', async () => {
		const dir = await tempDir();
		let requestUrl = '';
		let requestBody: Record<string, unknown> = {};
		const fakeFetch: FetchLike = async (input, init) => {
			requestUrl = String(input);
			requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
			return new Response(
				JSON.stringify({
					nodeId: 'nod_1',
					token: 'node-token-returned',
					controlUrl: 'https://cloud.example.com',
					mode: 'edge',
				}),
				{ status: 201, headers: { 'content-type': 'application/json' } },
			);
		};

		const options = parseJoinArgs(
			['https://cloud.example.com', '--token', TOKEN, '--name', 'edge-1', '--data-dir', dir],
			{ YOAL_AGENT_VERSION: '2.0.0' },
		);
		const joined = await joinNode(options, fakeFetch);

		expect(requestUrl).toBe('https://cloud.example.com/api/agent/join');
		expect(requestBody).toEqual({
			token: TOKEN,
			name: 'edge-1',
			version: '2.0.0',
			networkMode: 'external',
		});
		expect(joined.nodeId).toBe('nod_1');
		expect(joined.mode).toBe('edge');

		const file = nodeFilePath(dir);
		const stored = JSON.parse(await fs.readFile(file, 'utf8')) as Record<string, unknown>;
		expect(stored.nodeId).toBe('nod_1');
		expect(stored.token).toBe('node-token-returned');
		expect(stored.controlUrl).toBe('https://cloud.example.com');
		expect(stored.mode).toBe('edge');
		expect(typeof stored.joinedAt).toBe('string');
		expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
		expect((await fs.readdir(dir)).filter((name) => name.includes('.tmp-'))).toEqual([]);
	});

	test('rejects a malformed success response', async () => {
		const dir = await tempDir();
		const options = parseJoinArgs(
			['https://cloud.example.com', '--token', TOKEN, '--name', 'edge-1', '--data-dir', dir],
			{},
		);
		const fakeFetch: FetchLike = async () => new Response('{}', { status: 201 });
		await expect(joinNode(options, fakeFetch)).rejects.toThrow(JoinError);
	});
});
