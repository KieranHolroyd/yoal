import { describe, expect, test } from 'bun:test';
import { ASSISTANT_ONLY_TOOLS } from './constants';
import { CORE_TOOLS } from './tool-search';

describe('createToolbox', () => {
	test('core tools exist in the MCP catalog', async () => {
		const { readFileSync } = await import('node:fs');
		const source = readFileSync(new URL('../mcp.ts', import.meta.url), 'utf8');
		for (const name of CORE_TOOLS) {
			if (ASSISTANT_ONLY_TOOLS.has(name)) continue;
			expect({ name, registered: source.includes(`'${name}'`) }).toMatchObject({
				registered: true
			});
		}
	});
});
