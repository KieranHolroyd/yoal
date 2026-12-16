import { describe, expect, test } from 'bun:test';
import { completionScript, descriptionsFromHelp, levenshtein, subcommandsFromUsage, suggestCommand } from './completion.ts';
import { errorIdsFromBody, errorReferenceFromBody } from './errors.ts';
import { latestInScope, isAppSecretInvocation } from './commands/app-secrets.ts';
import { readSecretFromStdin, warnSecretArgument } from './secret-input.ts';

describe('did you mean (D332)', () => {
	test('levenshtein counts edits', () => {
		expect(levenshtein('deploy', 'deploy')).toBe(0);
		expect(levenshtein('deplyo', 'deploy')).toBe(2);
		expect(levenshtein('', 'abc')).toBe(3);
		expect(levenshtein('kitten', 'sitting')).toBe(3);
	});

	test('suggests the nearest command within two edits', () => {
		const names = ['deploy', 'deployments', 'domains', 'db', 'ai', 'logs', 'login'];
		expect(suggestCommand('deplyo', names)).toBe('deploy');
		expect(suggestCommand('lgos', names)).toBe('logs');
		expect(suggestCommand('DOMAINS', names)).toBe('domains');
		expect(suggestCommand('xy', names)).toBeUndefined();
		expect(suggestCommand('something', names)).toBeUndefined();
	});
});

describe('completion (D332)', () => {
	test('reads subcommands from a Commands: section, skipping continuations and placeholders', () => {
		const usage = `Usage: yoal thing <command>

Commands:
  list <repo>                  Names
  set <repo> <NAME>            Create or replace: --value, or piped on stdin, or
                               typed at a hidden prompt
  rm|remove <repo> <NAME>      Delete

Options:
  --json                       JSON output`;
		expect(subcommandsFromUsage(usage)).toEqual(['list', 'set', 'rm', 'remove']);
	});

	test('descriptions come from the main help', () => {
		const descriptions = descriptionsFromHelp(`Commands:
  login [--url <platform>] [--token <key>]  Sign in (browser by default)
  secret|var [list|set|rm] <repo>            Pipeline secrets and variables

Global:
  --profile <name>  Use a saved profile`);
		expect(descriptions.get('login')).toBe('Sign in (browser by default)');
		expect(descriptions.get('var')).toBe('Pipeline secrets and variables');
		expect(descriptions.has('--profile')).toBe(false);
	});

	test('scripts escape descriptions for their shell', () => {
		const descriptions = new Map([["it's", "a: 'quoted' thing"]]);
		const zsh = completionScript('zsh', { commands: ["it's"], descriptions });
		expect(zsh).toContain(`'it'\\''s:a\\: '\\''quoted'\\'' thing'`);
		const fish = completionScript('fish', { commands: ["it's"], descriptions });
		expect(fish).toContain(`-a 'it\\'s' -d 'a: \\'quoted\\' thing'`);
		const bash = completionScript('bash', { commands: ['deploy', 'db'] });
		expect(bash).toContain('compgen -W "completion db deploy help version --help --version --profile"');
	});
});

describe('error references (D331)', () => {
	test('reads errorId and requestId from flat and nested envelopes', () => {
		expect(errorReferenceFromBody({ error: 'internal', message: 'x', errorId: 'err_1' })).toBe('err_1');
		expect(errorReferenceFromBody({ error: 'internal', requestId: 'req_2', errorId: 'err_2' })).toBe('err_2');
		expect(errorIdsFromBody({ error: 'internal', requestId: 'req_2', errorId: 'err_2' })).toEqual({ requestId: 'req_2', errorId: 'err_2' });
		expect(errorIdsFromBody({ error: 'conflict', details: {}, requestId: 'req_4' })).toEqual({ requestId: 'req_4' });
		expect(errorReferenceFromBody({ error: { code: 'internal', requestId: 'req_3' } })).toBe('req_3');
		expect(errorReferenceFromBody('plain text')).toBeUndefined();
		expect(errorReferenceFromBody({ error: 'not_found' })).toBeUndefined();
	});
});

describe('secrets from stdin (D330)', () => {
	test('drops one trailing newline and keeps the rest', async () => {
		const read = (text: string) => readSecretFromStdin('Value', { stdin: { isTTY: false }, read: async () => text });
		expect(await read('token\n')).toBe('token');
		expect(await read('line1\nline2\r\n')).toBe('line1\nline2');
		await expect(read('\n')).rejects.toThrow('No value on stdin');
	});

	test('asks with a hidden prompt at a terminal', async () => {
		const value = await readSecretFromStdin('API key', { stdin: { isTTY: true }, prompt: async (question) => `typed for ${question}` });
		expect(value).toBe('typed for API key: ');
	});

	test('warns about an argument only at a terminal', () => {
		const lines: string[] = [];
		expect(warnSecretArgument('--token', '--token-stdin', { isTTY: true, write: (text) => lines.push(text) })).toBe(true);
		expect(lines[0]).toContain('--token puts the secret in your shell history');
		expect(warnSecretArgument('--token', '--token-stdin', { isTTY: false, write: (text) => lines.push(text) })).toBe(false);
		expect(lines).toHaveLength(1);
	});
});

describe('app secrets (D333)', () => {
	test('--project, -p, --project= and --org select app secrets; anything after -- does not', () => {
		expect(isAppSecretInvocation(['list', '--project', 'shop'])).toBe(true);
		expect(isAppSecretInvocation(['set', 'X', '-p', 'shop'])).toBe(true);
		expect(isAppSecretInvocation(['list', '--project=shop'])).toBe(true);
		expect(isAppSecretInvocation(['list', '--org'])).toBe(true);
		expect(isAppSecretInvocation(['list', 'repo'])).toBe(false);
		expect(isAppSecretInvocation(['set', 'repo', 'X', '--', '--org'])).toBe(false);
	});

	test('latestInScope keeps the newest version of each name in one scope', () => {
		const rows = [
			{ id: 'a', name: 'B', version: 1, projectId: 'p' },
			{ id: 'b', name: 'B', version: 3, projectId: 'p' },
			{ id: 'c', name: 'A', version: 1, projectId: 'p' },
			{ id: 'd', name: 'A', version: 9, projectId: null },
		];
		expect(latestInScope(rows, 'p').map((row) => row.id)).toEqual(['c', 'b']);
		expect(latestInScope(rows, null).map((row) => row.id)).toEqual(['d']);
	});
});
