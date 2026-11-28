import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NODE_SETTINGS, nodeManagedEnvKeys, validateNodeSetting } from '../../../packages/contracts/src/node-settings.ts';
import { AGENT_ENV_FILES, AGENT_ENV_RULES, AgentEnvManager, parseAgentEnvRequest } from './node-env.ts';
import { ValidationError } from './validate.ts';

const DIGEST = 'b'.repeat(64);
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('the helper’s copy of the node settings rules', () => {
	test('covers exactly the keys the dashboard manages', () => {
		expect([...Object.keys(AGENT_ENV_RULES), ...Object.keys(AGENT_ENV_FILES)].sort()).toEqual(nodeManagedEnvKeys());
	});

	test('agrees with contracts on valid and invalid examples', () => {
		const samples: Record<string, string[]> = {
			YOAL_CADDY_LISTEN: [':443,:80', '10.0.0.5:443', '443', ':99999'],
			YOAL_LOG_DRAIN_INTERVAL_MS: ['2000', '100'],
			YOAL_BUILDER_CPU_QUOTA: ['200%', '200'],
			YOAL_PIPELINE_ISOLATION: ['sandbox', 'vm'],
			YOAL_GIT_TOKEN_HOSTS: ['github.com,gitlab.example.com', 'bad host'],
		};
		for (const [key, values] of Object.entries(samples))
			for (const value of values) expect([key, value, AGENT_ENV_RULES[key]!(value)]).toEqual([key, value, validateNodeSetting(key, value) === null]);
		expect(NODE_SETTINGS.filter((spec) => spec.input === 'file').map((spec) => spec.path)).toEqual(
			Object.values(AGENT_ENV_FILES).map((file) => file.path),
		);
	});

	test('refuses anything outside the list, and values that could break the env file', () => {
		const bad = (body: unknown) => expect(() => parseAgentEnvRequest(body)).toThrow(ValidationError);
		bad({ digest: DIGEST, values: { YOAL_NODE_TOKEN: 'steal' }, files: {} });
		bad({ digest: DIGEST, values: { YOAL_PIPELINE_RUNNER_NAME: 'a"b' }, files: {} });
		bad({ digest: DIGEST, values: { YOAL_PIPELINE_CONTROL_URL: 'https://x/$HOME' }, files: {} });
		bad({ digest: 'nope', values: {}, files: {} });
		bad({ digest: DIGEST, values: {}, files: { YOAL_GIT_SSH_KEY: 'not a key' } });
		expect(parseAgentEnvRequest({ digest: DIGEST, values: { YOAL_LOG_DRAIN: '0' }, files: {} }).values).toEqual({ YOAL_LOG_DRAIN: '0' });
	});
});

describe('AgentEnvManager', () => {
	function rig(active: boolean) {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-agent-env-'));
		dirs.push(dir);
		const envFile = join(dir, 'agent.env');
		writeFileSync(envFile, 'YOAL_CONTROL_URL=https://control.test\nYOAL_NODE_TOKEN=tok\nYOAL_LOG_DRAIN=1\n');
		const calls: string[] = [];
		const manager = new AgentEnvManager({
			envFile,
			systemctl: async (args) => {
				calls.push(args.join(' '));
				return args[0] === 'is-active' ? (active ? 0 : 3) : 0;
			},
			sleep: async () => {},
			verifyAfterMs: 0,
		});
		return { envFile, calls, manager };
	}

	test('rewrites only the managed keys, then restarts the agent and builder', async () => {
		const { envFile, calls, manager } = rig(true);
		const result = manager.apply({ digest: DIGEST, values: { YOAL_LOG_DRAIN: '0', YOAL_PIPELINE_MAX_JOBS: '4' }, files: {} });
		expect(result.outcome).toBe('pending');
		const text = readFileSync(envFile, 'utf8');
		expect(text).toContain('YOAL_CONTROL_URL=https://control.test\nYOAL_NODE_TOKEN=tok\n');
		expect(text).toContain('YOAL_LOG_DRAIN=0');
		expect(text).toContain('YOAL_PIPELINE_MAX_JOBS=4');
		expect(text.match(/YOAL_LOG_DRAIN=/g)).toHaveLength(1);
		await Bun.sleep(10);
		expect(calls).toEqual(['try-restart yoal-builder.service', 'restart yoal-agent.service', 'is-active --quiet yoal-agent.service']);
		expect(manager.status()?.outcome).toBe('applied');
		// The same settings again change nothing.
		expect(manager.apply({ digest: DIGEST, values: { YOAL_LOG_DRAIN: '0', YOAL_PIPELINE_MAX_JOBS: '4' }, files: {} }).outcome).toBe('unchanged');
	});

	test('puts the old file back when the agent does not come up', async () => {
		const { envFile, manager } = rig(false);
		const before = readFileSync(envFile, 'utf8');
		manager.apply({ digest: DIGEST, values: { YOAL_CADDY_LISTEN: '10.0.0.5:443' }, files: {} });
		await Bun.sleep(10);
		expect(manager.status()?.outcome).toBe('reverted');
		expect(readFileSync(envFile, 'utf8')).toBe(before);
	});

	test('a key no longer set is removed', async () => {
		const { envFile, manager } = rig(true);
		manager.apply({ digest: DIGEST, values: {}, files: {} });
		await Bun.sleep(10);
		expect(readFileSync(envFile, 'utf8')).not.toContain('YOAL_LOG_DRAIN');
		expect(readFileSync(envFile, 'utf8')).toContain('YOAL_NODE_TOKEN=tok');
	});
});
