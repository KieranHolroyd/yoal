import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPrivateAddress } from './log-drains.ts';

/**
 * Outbound HTTP to addresses an org chose (uptime checks, org notification channels; D422, D423).
 *
 * Like cron's HTTP target (D284): every address the host resolves to must be public, and the
 * connection goes to the checked address with the hostname as TLS server name and `Host`, so a
 * DNS answer that changes between the check and the request cannot reach a private network.
 * Credentials in the URL are refused and redirects are never followed.
 */

export class EgressError extends Error {}

export type EgressFetch = (input: string, init: RequestInit & { tls?: { serverName?: string } }) => Promise<Response>;
export type HostResolver = (hostname: string) => Promise<string[]>;

export interface EgressSeams {
	fetch?: EgressFetch;
	resolveHost?: HostResolver;
}

export const defaultResolveHost: HostResolver = async (hostname) =>
	(await lookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** A name that never resolves publicly; refused before any lookup. */
export function isPrivateName(host: string): boolean {
	return /^localhost$|\.localhost$|\.local$|\.internal$|\.lan$|\.home\.arpa$/i.test(host);
}

/** A quick save-time check (no DNS): the scheme, credentials and private names or literals. */
export function egressProblem(raw: string, schemes: readonly string[] = ['https:', 'http:']): string | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return 'Not a valid URL.';
	}
	if (!schemes.includes(url.protocol)) return `Only ${schemes.map((scheme) => scheme.replace(':', '://')).join(' and ')} URLs are allowed.`;
	if (url.username || url.password) return 'Put credentials in a header or token, not in the URL.';
	const host = url.hostname.replace(/^\[|\]$/g, '');
	if (isPrivateName(host)) return `${host} is a private name.`;
	if (isIP(host) !== 0 && isPrivateAddress(host)) return `${host} is a private address.`;
	return null;
}

/** `fetch` with the egress check. Throws `EgressError` for a refused destination. */
export async function egressFetch(raw: string, init: RequestInit, seams: EgressSeams = {}): Promise<Response> {
	const doFetch: EgressFetch = seams.fetch ?? ((input, options) => globalThis.fetch(input, options as RequestInit));
	const resolveHost = seams.resolveHost ?? defaultResolveHost;
	const problem = egressProblem(raw);
	if (problem) throw new EgressError(problem);
	const url = new URL(raw);
	const host = url.hostname.replace(/^\[|\]$/g, '');
	const request: RequestInit = { ...init, redirect: 'manual' };
	if (isIP(host) !== 0) return doFetch(url.toString(), request);
	const addresses = await resolveHost(host);
	if (addresses.length === 0) throw new Error(`${host} did not resolve.`);
	const blocked = addresses.find(isPrivateAddress);
	if (blocked) throw new EgressError(`${host} resolves to a private address (${blocked}).`);
	const address = addresses[0]!;
	const pinned = new URL(url.toString());
	pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
	const headers = new Headers(init.headers);
	headers.set('host', url.host);
	return doFetch(pinned.toString(), { ...request, headers, ...(url.protocol === 'https:' ? { tls: { serverName: host } } : {}) });
}

/** A `fetch`-shaped function for the chat notifiers' `fetch` option, with the egress check. */
export function egressFetchFor(seams: EgressSeams = {}): typeof fetch {
	return ((input: string | URL | Request, init?: RequestInit) =>
		egressFetch(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, init ?? {}, seams)) as typeof fetch;
}
