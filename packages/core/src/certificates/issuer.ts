import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CertificateRelay } from '@yoal/contracts';

/**
 * The control-plane issuer (HA-PLAN H20 on the S4 outcome, O1). Caddy no longer issues for an
 * ingress in the shared-certificate mode: one issuer runs beside the control plane, under the ACME
 * lease per host, and the holder's pair is sealed and distributed (CLUSTERING §7.3).
 *
 * The issuer is an interface so the protocol implementation stays replaceable and testable. This
 * build ships the `lego` adapter (S4's measured client: one order per name set, 12–25 s against a
 * real Cloudflare zone) and no in-process ACME client.
 */
export interface IssuedCertificatePair {
	certPem: string;
	keyPem: string;
	/** Any chain the issuer returned; `certPem` is the leaf plus intermediates today. */
	chainPem?: string;
}

export interface IssueContext {
	/** The lease holder's HTTP-01 relay, when the order uses HTTP-01 rather than DNS-01. */
	relay?: CertificateRelay;
	signal?: AbortSignal;
}

export interface CertificateIssuer {
	/** Issue (or renew) one certificate for `host`. Throws on failure so the sweep retries. */
	issue(host: string, context?: IssueContext): Promise<IssuedCertificatePair>;
}

export interface LegoIssuerOptions {
	/** The `lego` binary. The release image installs it beside the control plane (S4 design B). */
	bin: string;
	email: string;
	/** ACME directory; defaults to Let's Encrypt production inside lego. */
	directory?: string;
	/** `cloudflare` today; the provider plugins H20 adds pass the same flag. */
	dnsProvider?: string;
	/** Extra `--dns.propagation-*` flags or a provider credential env, passed through unchanged. */
	env?: Record<string, string>;
	/** Injected for tests. */
	exec?: (cmd: string[], env: Record<string, string | undefined>) => Promise<{ code: number; stdout: string; stderr: string }>;
}

/** `lego run` in a throwaway directory; the pair is read, then every byte on disk is removed. */
export class LegoAcmeIssuer implements CertificateIssuer {
	private readonly run: NonNullable<LegoIssuerOptions['exec']>;

	constructor(private readonly options: LegoIssuerOptions) {
		this.run =
			options.exec ??
			(async (cmd, env) => {
				// Only what the binary needs: never inherit YOAL_MASTER_KEY or node tokens.
				const child = Bun.spawn(cmd, {
					env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', ...env },
					stdout: 'pipe',
					stderr: 'pipe',
				});
				const [stdout, stderr] = await Promise.all([
					new Response(child.stdout).text(),
					new Response(child.stderr).text(),
				]);
				return { code: await child.exited, stdout, stderr };
			});
	}

	async issue(host: string): Promise<IssuedCertificatePair> {
		if (!this.options.bin.trim()) throw new Error('No lego binary is configured (YOAL_LEGO_BIN).');
		if (!this.options.email.trim()) throw new Error('ACME needs an account email (YOAL_ACME_EMAIL).');
		const dir = await mkdtemp(join(tmpdir(), 'yoal-acme-'));
		try {
			// lego v5 takes every option after the command; v4 read them as global flags before it.
			const args = [
				'run',
				'--accept-tos',
				'--email',
				this.options.email,
				'--domains',
				host,
				'--path',
				dir,
			];
			if (this.options.directory) args.push('--server', this.options.directory);
			if (this.options.dnsProvider) args.push('--dns', this.options.dnsProvider);
			const result = await this.run([this.options.bin, ...args], this.options.env ?? {});
			if (result.code !== 0)
				throw new Error(`lego exited ${result.code} for ${host}: ${legoFailureReason(`${result.stderr}\n${result.stdout}`)}`);
			const base = join(dir, 'certificates', `${host.replace(/^\*\./, '_.')}.crt`);
			const certPem = await readFile(base, 'utf8');
			const keyPem = await readFile(base.replace(/\.crt$/, '.key'), 'utf8');
			return { certPem, keyPem, chainPem: certPem };
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => undefined);
		}
	}
}

/**
 * Why lego failed, from its output. lego logs progress at INFO and prints an account banner before
 * it does anything; the reason is the last ERROR/WARN line (or plain text) at the end. Keeping the
 * start of the output would report only the banner.
 */
export function legoFailureReason(output: string, max = 600): string {
	const kept: string[] = [];
	let banner = false;
	for (const raw of output.split('\n')) {
		const line = raw.trim();
		if (!line) continue;
		const logged = /^\d{4}-\d{2}-\d{2}T\S+\s+[A-Z]+\s/.test(line);
		// The account banner follows a "HEADS UP" WARN line and runs until the next log line.
		if (/HEADS UP/.test(line)) {
			banner = true;
			continue;
		}
		if (logged) banner = false;
		if (banner || /^\S+\s+INFO\s/.test(line)) continue;
		kept.push(line);
	}
	const reason = (kept.length > 0 ? kept.join('\n') : output.trim()) || 'no output';
	return reason.length > max ? `…${reason.slice(-max)}` : reason;
}

/**
 * The issuer this control plane should use, from the environment. Null means none is configured,
 * which is the flag-off shape and also an explicit refusal rather than a silent public-CA attempt.
 */
export function acmeIssuerFromEnv(
	env: Record<string, string | undefined> = process.env,
): CertificateIssuer | null {
	const bin = env.YOAL_LEGO_BIN?.trim();
	const email = env.YOAL_ACME_EMAIL?.trim() ?? env.YOAL_ACME_ACCOUNT_EMAIL?.trim();
	if (!bin || !email) return null;
	const dnsProvider = env.YOAL_ACME_DNS_PROVIDER?.trim() || 'cloudflare';
	const credentialEnv: Record<string, string> = {};
	// lego reads provider credentials from the environment; pass only the ones it documents.
	if (dnsProvider === 'cloudflare') {
		const token = cloudflareToken(env);
		// lego reads CF_DNS_API_TOKEN; CF_API_TOKEN is kept for wrappers that still look for it.
		if (token) Object.assign(credentialEnv, { CF_DNS_API_TOKEN: token, CF_API_TOKEN: token });
	}
	return new LegoAcmeIssuer({
		bin,
		email,
		...(env.YOAL_ACME_CA?.trim() ? { directory: env.YOAL_ACME_CA.trim() } : {}),
		dnsProvider,
		env: credentialEnv,
	});
}

/**
 * The DNS-01 token: lego's own `CF_DNS_API_TOKEN` when an operator set one on purpose, then the
 * platform's Cloudflare token (the one every other Cloudflare call uses; the installer stores it in
 * a file, `YOAL_CLOUDFLARE_TOKEN_FILE`, and bootstrapped nodes use the `_API_` spelling). The
 * generic `CF_API_TOKEN`/`CLOUDFLARE_DNS_API_TOKEN` come last: a leftover one must not shadow the
 * platform token, or a newly added zone can never get a certificate.
 */
function cloudflareToken(env: Record<string, string | undefined>): string | undefined {
	const direct = (key: string) => env[key]?.trim() || undefined;
	const fromFile = (key: string) => {
		const path = env[key]?.trim();
		if (!path) return undefined;
		try {
			return readFileSync(path, 'utf8').trim() || undefined;
		} catch {
			return undefined; // unreadable: try the next source
		}
	};
	return (
		direct('CF_DNS_API_TOKEN') ??
		direct('YOAL_CLOUDFLARE_API_TOKEN') ??
		fromFile('YOAL_CLOUDFLARE_API_TOKEN_FILE') ??
		fromFile('YOAL_CLOUDFLARE_TOKEN_FILE') ??
		direct('CF_API_TOKEN') ??
		direct('CLOUDFLARE_DNS_API_TOKEN')
	);
}
