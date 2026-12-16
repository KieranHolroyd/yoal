import { readFileSync, readdirSync } from 'node:fs';

/**
 * The MCP server's source as one string, for tests that check tool names against prompts, docs
 * and policies: the entry file (`mcp.ts`) plus every domain module under `mcp/`, where each tool
 * is registered with `tool(` at one tab of indentation.
 */
export function readMcpSource(): string {
	const dir = new URL('./mcp/', import.meta.url);
	const modules = readdirSync(dir)
		.filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
		.sort()
		.map((file) => readFileSync(new URL(file, dir), 'utf8'));
	return [readFileSync(new URL('./mcp.ts', import.meta.url), 'utf8'), ...modules].join('\n');
}
