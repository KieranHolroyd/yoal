import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { readMcpSource } from '../mcp-source.test-support';
import { CONFIRM_TOOLS, needsConfirmation } from './confirm-policy';
import { ASSISTANT_ONLY_TOOLS } from './constants';

const mcpSource = readMcpSource();
// Pipelines tools are declared in ../mcp-pipelines.ts and registered by ../mcp.ts in a loop.
const pipelineSource = readFileSync(new URL('../mcp-pipelines.ts', import.meta.url), 'utf8');
const pipelineToolNames = [...pipelineSource.matchAll(/\n\t\t\tname: '([a-z_]+)',/g)].map((match) => match[1]);
const registered = new Set([...[...mcpSource.matchAll(/\n\ttool\(\n\t\t'([a-z_]+)',/g)].map((match) => match[1]), ...pipelineToolNames]);

describe('assistant confirmation policy', () => {
	test('production-changing tools need a click even when not annotated destructive', () => {
		for (const name of [
			'set_access',
			'create_share_link',
			'promote_deployment',
			'rollback',
			'rotate_database_credentials',
			'create_database_credential',
			'rotate_database_credential',
			'deploy_site'
		])
			expect(needsConfirmation(name, { destructiveHint: false })).toBe(true);
		expect(needsConfirmation('whoami', { destructiveHint: false })).toBe(false);
		expect(needsConfirmation('delete_project', { destructiveHint: true })).toBe(true);
	});

	test('every confirm-list entry is a tool the MCP catalog registers', () => {
		expect(registered.size).toBeGreaterThan(20);
		for (const name of CONFIRM_TOOLS) expect(registered.has(name) || ASSISTANT_ONLY_TOOLS.has(name)).toBe(true);
	});

	test('IAM writes need a click even though their MCP annotations are not destructive', () => {
		for (const name of ['create_service_account', 'bind_role', 'unbind_role'])
			expect(needsConfirmation(name, { destructiveHint: false })).toBe(true);
	});
});
