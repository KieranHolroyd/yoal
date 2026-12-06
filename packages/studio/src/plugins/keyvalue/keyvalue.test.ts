import { describe, expect, test } from 'bun:test';
import { gateCommand } from './gate.ts';
import { commandLine, quoteArg } from './structure.ts';
import { argText, tokenize } from './tokenize.ts';

describe('read-only gate', () => {
	const ro = (line: string, flags: string[] | null | undefined) => gateCommand(argvOf(line), flags, true);
	const rw = (line: string, flags: string[] | null | undefined) => gateCommand(argvOf(line), flags, false);

	test('a read-only session needs the readonly flag', () => {
		expect(ro('GET a', ['readonly', 'fast'])).toEqual({ allow: true });
		expect(ro('SET a b', ['write', 'denyoom'])).toMatchObject({ allow: false, code: 'read_only' });
		expect(ro('DEL a', ['write'])).toMatchObject({ allow: false, code: 'read_only' });
		expect(ro('NOPE', null)).toMatchObject({ allow: false, code: 'read_only' });
	});

	test('the denylist applies to every session, even read-only flagged commands', () => {
		for (const line of [
			'KEYS *',
			'MONITOR',
			'SUBSCRIBE ch',
			'PSUBSCRIBE c*',
			'SSUBSCRIBE ch',
			'BLPOP q 0',
			'BZPOPMIN z 0',
			'WAIT 1 0',
			'DEBUG SLEEP 10',
			'CLIENT LIST',
			'CONFIG SET appendonly no',
			'ACL SETUSER x on',
			'SCRIPT FLUSH',
			'FUNCTION LIST',
			"EVAL \"redis.call('del','a')\" 0",
			'EVAL_RO "return 1" 0',
			'FCALL_RO f 0',
			'MULTI',
			'EXEC',
			'SHUTDOWN',
			'SYNC',
			'PSYNC ? -1',
			'SAVE',
			'BGSAVE',
			'SELECT 1',
			'SWAPDB 0 1',
		]) {
			// Even with flags that would otherwise pass.
			expect(ro(line, ['readonly']), line).toMatchObject({ allow: false, code: 'forbidden' });
			expect(rw(line, ['readonly']), line).toMatchObject({ allow: false, code: 'forbidden' });
		}
	});

	test('without COMMAND INFO a static allowlist decides, failing closed', () => {
		expect(ro('GET a', undefined)).toEqual({ allow: true });
		expect(ro('SCAN 0 MATCH a:*', undefined)).toEqual({ allow: true });
		expect(ro('MEMORY USAGE a', undefined)).toEqual({ allow: true });
		expect(ro('MEMORY PURGE', undefined)).toMatchObject({ allow: false, code: 'read_only' });
		expect(ro('SET a b', undefined)).toMatchObject({ allow: false, code: 'read_only' });
		expect(ro('JSON.GET doc', undefined)).toMatchObject({ allow: false, code: 'read_only' });
		// Write sessions do not need COMMAND INFO: the owner ACL decides.
		expect(rw('SET a b', undefined)).toEqual({ allow: true });
	});
});

function argvOf(line: string): string[] {
	return tokenize(line).map(argText);
}

describe('structure edits', () => {
	test('command lines quote every argument and round-trip through the tokenizer', () => {
		expect(commandLine('RENAMENX', ['a', 'b'])).toBe('RENAMENX "a" "b"');
		expect(quoteArg('say "hi"\\')).toBe('"say \\"hi\\"\\\\"');
		expect(quoteArg('a\nb\tc\u0001')).toBe('"a\\nb\\tc\\x01"');
		for (const key of ['user:1', 'with space', 'quote"back\\slash', 'line\nbreak', 'ctl\u0007', 'é ü'])
			expect(tokenize(commandLine('UNLINK', [key]))).toEqual(['UNLINK', key]);
	});
});
