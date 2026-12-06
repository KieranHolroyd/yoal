import { describe, expect, test } from 'bun:test';
import {
	BuildValidationError,
	gitAuthEnv,
	gitSshEnv,
	redactSecret,
} from './command.ts';

describe('clone credentials', () => {
	const hosts = ['github.com'];

	test('never sends the token to another host, scheme or a URL with its own credentials', () => {
		expect(gitAuthEnv('https://attacker.example/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://github.com.attacker.example/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://github.com:8443/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('http://github.com/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('git@github.com:acme/app.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://me:pw@github.com/x.git', 'tok', hosts)).toEqual({});
		expect(gitAuthEnv('https://github.com/acme/app.git', null, hosts)).toEqual({});
		expect(gitAuthEnv('https://git.corp:8443/x.git', 'tok', ['git.corp:8443']).GIT_CONFIG_KEY_0).toBe(
			'http.https://git.corp:8443/.extraHeader',
		);
	});

	test('redacts a token from git output', () => {
		expect(redactSecret('fatal: https://x-access-token:secret@github.com/x failed secret', 'secret')).toBe(
			'fatal: https://***@github.com/x failed ***',
		);
	});
});

describe('SSH deploy key', () => {
	const ssh = { keyPath: '/etc/yoal/git-deploy-key', knownHostsPath: null, fallbackKnownHostsPath: '/var/lib/yoal-builder/known_hosts' };

	test('never applies to other URLs or without a key, and refuses shell syntax in paths', () => {
		expect(gitSshEnv('https://github.com/acme/app.git', ssh)).toEqual({});
		expect(gitSshEnv('git@github.com:acme/app.git', { ...ssh, keyPath: null })).toEqual({});
		expect(() => gitSshEnv('git@github.com:acme/app.git', { ...ssh, fallbackKnownHostsPath: "/tmp/b'; touch /x'" })).toThrow(
			BuildValidationError,
		);
	});
});
