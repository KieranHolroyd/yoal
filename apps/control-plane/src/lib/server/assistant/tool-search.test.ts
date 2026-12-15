import { describe, expect, test } from 'bun:test';
import { ASSISTANT_ONLY_TOOLS } from './constants';
import { CORE_TOOLS } from './tool-search';

describe('createToolbox', () => {
	test('core tools exist in the MCP catalog', async () => {
		const { readMcpSource } = await import('../mcp-source.test-support');
		const source = readMcpSource();
		for (const name of CORE_TOOLS) {
			if (ASSISTANT_ONLY_TOOLS.has(name)) continue;
			expect({ name, registered: source.includes(`'${name}'`) }).toMatchObject({
				registered: true
			});
		}
	});
});
