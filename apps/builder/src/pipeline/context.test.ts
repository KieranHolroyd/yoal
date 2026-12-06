import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	inheritedEnv,
} from './context.ts';

const root = mkdtempSync(join(tmpdir(), 'yoal-context-'));
const workspace = join(root, 'workspace');
mkdirSync(join(workspace, 'apps', 'web'), { recursive: true });
mkdirSync(join(root, 'outside'));
symlinkSync(join(root, 'outside'), join(workspace, 'escape'));
writeFileSync(join(workspace, 'bun.lock'), 'lock-a');
writeFileSync(join(workspace, 'apps', 'web', 'package.json'), '{}');
writeFileSync(join(workspace, 'apps', 'web', 'notes.txt'), 'n');

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('env layering', () => {
	test('only allowlisted variables are inherited; the job token never is', () => {
		const env = inheritedEnv({ PATH: '/bin', HOME: '/h', YOAL_JOB_TOKEN: 'tok', YOAL_NODE_TOKEN: 'node', AWS_SECRET: 'x' });
		expect(env).toEqual({ PATH: '/bin', HOME: '/h' });
	});
});
