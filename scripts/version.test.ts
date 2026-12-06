import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { decideAutoBump } from './version.ts';

describe('decideAutoBump', () => {
	const base = { working: '0.1.0\n', indexed: '0.1.0\n', released: '0.1.0\n' };

	test('bumps once per release: a pending bump (automatic or manual) is left alone', () => {
		expect(decideAutoBump({ ...base, working: '0.1.1', indexed: '0.1.1', staged: ['install.sh'] }).action).toBe('none');
		expect(decideAutoBump({ ...base, working: '1.0.0', indexed: '1.0.0', staged: ['install.sh'] }).action).toBe('none');
	});

	test('never lands below the released version when this checkout is behind', () => {
		expect(decideAutoBump({ ...base, working: '0.1.0', released: '0.3.0', staged: ['install.sh'] })).toMatchObject({ action: 'bump', version: '0.3.1' });
	});
});

describe('pre-commit hook in a real repository', () => {
	let dir: string;
	const sh = (cmd: string[], cwd: string, env: Record<string, string> = {}) => {
		const result = Bun.spawnSync({
			cmd,
			cwd,
			env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', ...env },
			stdout: 'pipe',
			stderr: 'pipe',
		});
		const out = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
		if (result.exitCode !== 0) throw new Error(`${cmd.join(' ')} failed: ${out}`);
		return out;
	};
	const committed = (repo: string) => sh(['git', 'show', 'HEAD:VERSION'], repo);
	const commit = (repo: string, file: string, env: Record<string, string> = {}) => {
		mkdirSync(join(repo, file, '..'), { recursive: true });
		writeFileSync(join(repo, file), `${Math.random()}\n`);
		sh(['git', 'add', file], repo);
		return sh(['git', 'commit', '-q', '-m', file], repo, env);
	};

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), 'yoal-version-')));
		const root = resolve(import.meta.dir, '..');
		const seed = join(dir, 'seed');
		mkdirSync(seed);
		// The real hook + script + semver module, exactly as they sit in the repository.
		for (const path of ['.githooks', 'scripts/version.ts', 'packages/contracts/src/semver.ts'])
			cpSync(join(root, path), join(seed, path), { recursive: true });
		writeFileSync(join(seed, 'VERSION'), '0.1.0\n');
		sh(['git', 'init', '-q', '-b', 'main'], seed);
		sh(['git', 'add', '.'], seed);
		sh(['git', 'commit', '-q', '-m', 'release 0.1.0'], seed);
		sh(['git', 'clone', '-q', '--bare', seed, join(dir, 'origin.git')], dir);
		sh(['git', 'clone', '-q', join(dir, 'origin.git'), join(dir, 'work')], dir);
		// What `bun install` does through the root `prepare` script.
		sh(['git', 'config', 'core.hooksPath', '.githooks'], join(dir, 'work'));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test('one automatic patch per release, inside the commit; docs never bump', () => {
		const work = join(dir, 'work');
		commit(work, 'docs/notes.md');
		expect(committed(work)).toBe('0.1.0\n');

		const out = commit(work, 'packages/core/src/x.ts');
		expect(out).toContain('0.1.0 → 0.1.1');
		expect(committed(work)).toBe('0.1.1\n');

		commit(work, 'apps/agent/src/y.ts');
		expect(committed(work)).toBe('0.1.1\n'); // same unreleased batch

		sh(['git', 'push', '-q', 'origin', 'main'], work);
		sh(['git', 'fetch', '-q', 'origin'], work);
		commit(work, 'apps/agent/src/z.ts');
		expect(committed(work)).toBe('0.1.2\n'); // next release
	});
});
