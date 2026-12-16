import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectHostResolver, hostDnsAlreadySet, resolvedDropIn, rewriteResolvConf } from './host-dns.ts';

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-host-dns-'));
	dirs.push(dir);
	return dir;
}
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('rewriteResolvConf', () => {
	test('replaces the nameservers and keeps search and options', () => {
		const out = rewriteResolvConf('# from DHCP\nsearch example.internal\nnameserver 10.0.0.2\nnameserver 10.0.0.3\noptions edns0 trust-ad\n');
		const lines = out.trim().split('\n');
		expect(lines[0]).toStartWith('# Written by the Yoal installer');
		expect(lines.slice(1, 4)).toEqual(['nameserver 1.1.1.1', 'nameserver 1.0.0.1', 'nameserver 2606:4700:4700::1111']);
		expect(out).toContain('search example.internal');
		expect(out).toContain('options edns0 trust-ad');
		expect(out).not.toContain('10.0.0.2');
	});

	test('is stable when run on its own output', () => {
		const once = rewriteResolvConf('nameserver 10.0.0.2\nsearch lan\n');
		expect(rewriteResolvConf(once)).toBe(once);
		expect(hostDnsAlreadySet(once)).toBe(true);
	});
});

describe('hostDnsAlreadySet', () => {
	test('needs exactly the Cloudflare servers, in order', () => {
		expect(hostDnsAlreadySet('nameserver 1.1.1.1\n')).toBe(false);
		expect(hostDnsAlreadySet('nameserver 1.0.0.1\nnameserver 1.1.1.1\nnameserver 2606:4700:4700::1111\n')).toBe(false);
		expect(hostDnsAlreadySet('nameserver 1.1.1.1\nnameserver 1.0.0.1\nnameserver 2606:4700:4700::1111\n')).toBe(true);
	});
});

test('resolvedDropIn routes every name to the global servers', () => {
	const conf = resolvedDropIn();
	expect(conf).toContain('[Resolve]');
	expect(conf).toContain('DNS=1.1.1.1 1.0.0.1 2606:4700:4700::1111');
	expect(conf).toContain('Domains=~.');
});

describe('detectHostResolver', () => {
	test('a plain file', () => {
		const path = join(tempDir(), 'resolv.conf');
		writeFileSync(path, 'nameserver 10.0.0.2\n');
		expect(detectHostResolver(path)).toEqual({ kind: 'file' });
	});

	test('a link into systemd-resolved', () => {
		const path = join(tempDir(), 'resolv.conf');
		symlinkSync('../run/systemd/resolve/stub-resolv.conf', path);
		expect(detectHostResolver(path)).toEqual({ kind: 'resolved' });
	});

	test('a link to another manager is left alone', () => {
		const path = join(tempDir(), 'resolv.conf');
		symlinkSync('/run/resolvconf/resolv.conf', path);
		expect(detectHostResolver(path)).toEqual({ kind: 'managed', target: '/run/resolvconf/resolv.conf' });
	});

	test('a file bind-mounted by a container runtime is left alone', () => {
		const path = join(tempDir(), 'resolv.conf');
		writeFileSync(path, 'nameserver 127.0.0.11\n');
		const mountInfo = `1 0 0:1 / / rw - overlay overlay rw\n512 1 254:1 /docker/containers/x/resolv.conf ${path} rw - ext4 /dev/vda1 rw\n`;
		expect(detectHostResolver(path, mountInfo)).toEqual({ kind: 'managed', target: 'a bind mount (container runtime)' });
		expect(detectHostResolver(path, '1 0 0:1 / / rw - overlay overlay rw\n')).toEqual({ kind: 'file' });
	});

	test('missing', () => {
		expect(detectHostResolver(join(tempDir(), 'nope'))).toEqual({ kind: 'missing' });
	});
});
