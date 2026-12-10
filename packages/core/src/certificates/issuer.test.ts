import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LegoAcmeIssuer, acmeIssuerFromEnv } from './issuer.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-issuer-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Stands in for lego: records the call and writes a pair where `--path` says. */
function fakeLego(calls: Array<{ cmd: string[]; env: Record<string, string | undefined> }>) {
	return async (cmd: string[], env: Record<string, string | undefined>) => {
		calls.push({ cmd, env });
		const path = cmd[cmd.indexOf('--path') + 1]!;
		const host = cmd[cmd.indexOf('--domains') + 1]!.replace(/^\*\./, '_.');
		await mkdir(join(path, 'certificates'), { recursive: true });
		await writeFile(join(path, 'certificates', `${host}.crt`), 'CERT');
		await writeFile(join(path, 'certificates', `${host}.key`), 'KEY');
		return { code: 0, stdout: '', stderr: '' };
	};
}

describe('LegoAcmeIssuer', () => {
	test('passes every option after `run`, as lego v5 requires', async () => {
		const calls: Array<{ cmd: string[]; env: Record<string, string | undefined> }> = [];
		const issuer = new LegoAcmeIssuer({ bin: '/usr/local/bin/lego', email: 'ops@example.com', dnsProvider: 'cloudflare', exec: fakeLego(calls) });
		const pair = await issuer.issue('*.example.com');
		expect(pair.certPem).toBe('CERT');
		const [cmd] = calls.map((call) => call.cmd);
		expect(cmd!.slice(0, 2)).toEqual(['/usr/local/bin/lego', 'run']);
		expect(cmd).toContain('--accept-tos');
		expect(cmd!.slice(cmd!.indexOf('--dns'), cmd!.indexOf('--dns') + 2)).toEqual(['--dns', 'cloudflare']);
	});
});

describe('acmeIssuerFromEnv', () => {
	test('gives lego the platform Cloudflare token from the installer token file as CF_DNS_API_TOKEN', async () => {
		const file = join(dir, 'cloudflare.token');
		writeFileSync(file, 'cf-secret\n');
		const issuer = acmeIssuerFromEnv({ YOAL_LEGO_BIN: '/usr/local/bin/lego', YOAL_ACME_EMAIL: 'ops@example.com', YOAL_CLOUDFLARE_TOKEN_FILE: file });
		const options = (issuer as unknown as { options: { env: Record<string, string> } }).options;
		expect(options.env.CF_DNS_API_TOKEN).toBe('cf-secret');
	});

	test('an explicit lego token wins over the file', () => {
		const issuer = acmeIssuerFromEnv({ YOAL_LEGO_BIN: '/usr/local/bin/lego', YOAL_ACME_EMAIL: 'ops@example.com', CF_DNS_API_TOKEN: 'explicit', YOAL_CLOUDFLARE_TOKEN_FILE: '/nonexistent' });
		const options = (issuer as unknown as { options: { env: Record<string, string> } }).options;
		expect(options.env.CF_DNS_API_TOKEN).toBe('explicit');
	});
});
