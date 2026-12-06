import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	ActionResolver,
} from './remote-actions.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-remote-actions-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let counter = 0;

function dirs(): { workspace: string; toolCache: string } {
	const base = join(root, `case-${++counter}`);
	const workspace = join(base, 'workspace');
	const toolCache = join(base, 'tool-cache');
	mkdirSync(workspace, { recursive: true });
	return { workspace, toolCache };
}

const ACTION = 'runs: { using: node20, main: index.js }\n';

describe('ActionResolver', () => {
	test('local actions resolve inside the workspace only', async () => {
		const { workspace, toolCache } = dirs();
		mkdirSync(join(workspace, 'act'));
		writeFileSync(join(workspace, 'act', 'action.yaml'), ACTION);
		const resolver = new ActionResolver({ workspace, toolCache });
		const action = await resolver.resolve({ kind: 'local', path: 'act' }, './act');
		expect(action.repository).toBeNull();
		expect(action.manifest.runs.using).toBe('node20');
		await expect(resolver.resolve({ kind: 'local', path: '../..' }, './../..')).rejects.toThrow(/outside the workspace/);
	});
});
