import { describe, expect, test } from 'bun:test';
import { lostLinkHint, missingTokenHelp, readSetupToken, setupLink, setupTokenFiles } from './setup-link.ts';

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789';

describe('setupTokenFiles', () => {
	test('the installer file first, then the control plane fallback in the data dir', () => {
		const env = new Map([['YOAL_DATA_DIR', '/var/lib/yoal/data']]);
		expect(setupTokenFiles(env, '/etc/yoal/setup-token')).toEqual(['/etc/yoal/setup-token', '/var/lib/yoal/data/setup-token']);
	});

	test('YOAL_SETUP_TOKEN_FILE replaces the installer file, as it does in the control plane', () => {
		const env = new Map([
			['YOAL_SETUP_TOKEN_FILE', '/srv/token'],
			['YOAL_DATA_DIR', '/data'],
		]);
		expect(setupTokenFiles(env, '/etc/yoal/setup-token')).toEqual(['/srv/token', '/data/setup-token']);
	});

	test('no data dir: just the one file', () => {
		expect(setupTokenFiles(new Map(), '/etc/yoal/setup-token')).toEqual(['/etc/yoal/setup-token']);
	});
});

describe('readSetupToken', () => {
	test('falls through a missing or short file to the next one', () => {
		const files: Record<string, string> = { '/b': 'short\n', '/c': `${TOKEN}\n` };
		const read = (file: string) => {
			const value = files[file];
			if (value === undefined) throw new Error('ENOENT');
			return value;
		};
		expect(readSetupToken(['/a', '/b', '/c'], read)).toEqual({ token: TOKEN, file: '/c' });
	});

	test('null when no file holds a token', () => {
		expect(readSetupToken(['/a'], () => '')).toBeNull();
	});
});

describe('messages', () => {
	test('the link carries the token and the prefilled email', () => {
		expect(setupLink('https://control.example.com', TOKEN, 'me@example.com')).toBe(
			`https://control.example.com/setup?token=${TOKEN}&email=me%40example.com`,
		);
	});

	test('a missing token names the real files and sudo cat before the journal', () => {
		const lines = missingTokenHelp(['/etc/yoal/setup-token', '/var/lib/yoal/data/setup-token'], 'http://203.0.113.7');
		const text = lines.join('\n');
		expect(lines[0]).toContain('/etc/yoal/setup-token or /var/lib/yoal/data/setup-token');
		expect(text).toContain('sudo cat /etc/yoal/setup-token');
		expect(text).toContain('sudo cat /var/lib/yoal/data/setup-token');
		expect(text).toContain('http://203.0.113.7/setup?token=<token>');
		expect(text.indexOf('sudo cat')).toBeLessThan(text.indexOf('journalctl'));
	});

	test('the lost-link hint names the file the token came from', () => {
		expect(lostLinkHint('/var/lib/yoal/data/setup-token')).toStartWith('Lost it? sudo cat /var/lib/yoal/data/setup-token');
	});
});
