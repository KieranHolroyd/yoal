import type { InboundEnvelope } from './inbound.ts';

/**
 * The spam filter (EMAIL.md §6.2, D539): rspamd, run beside `yoal-mail` by the helper and asked
 * over HTTP on a unix socket. rspamd decides the score; its action decides what happens to the
 * message. Whatever goes wrong here, the answer is `null` and the mail is taken without a score:
 * a filter that is down must not lose mail.
 */

export interface SpamVerdict {
	/** `reject` answers 550, `mark` keeps the message as suspicious and does not forward it. */
	action: 'pass' | 'mark' | 'reject';
	score: number;
	/** What counted against it, heaviest first. */
	reasons: string[];
}

export interface SpamChecker {
	/** `mta` is the name this server writes in `Authentication-Results`. */
	check(raw: Buffer, envelope: InboundEnvelope, recipients: string[], mta: string): Promise<SpamVerdict | null>;
}

/** rspamd gives up on a slow lookup after 8 seconds and answers with what it has. */
const CHECK_TIMEOUT_MS = 15_000;
const PING_TIMEOUT_MS = 2_000;
const PING_EVERY_MS = 30_000;

/** What a request header can carry: an address outside visible ASCII is sent without those characters. */
const headerValue = (value: string) => value.replace(/[^\x21-\x7e]/g, '').slice(0, 400);

export class RspamdFilter implements SpamChecker {
	private readonly base: string;
	private readonly unix: string | undefined;
	private readonly now: () => number;
	private readonly log: (message: string) => void;
	private up = false;
	private lastPingAt = -Infinity;

	constructor(options: { url: string; now?: () => number; log?: (message: string) => void }) {
		this.unix = options.url.startsWith('unix:') ? options.url.slice('unix:'.length) : undefined;
		this.base = this.unix ? 'http://rspamd' : options.url.replace(/\/+$/, '');
		this.now = options.now ?? Date.now;
		this.log = options.log ?? (() => {});
	}

	private request(path: string, init: RequestInit, timeoutMs: number): Promise<Response> {
		const options = { ...init, signal: AbortSignal.timeout(timeoutMs), ...(this.unix ? { unix: this.unix } : {}) };
		return fetch(`${this.base}${path}`, options as RequestInit);
	}

	/** Whether it answered last time. Asks again in the background, at most every 30 seconds. */
	status(): 'ok' | 'down' {
		if (this.now() - this.lastPingAt >= PING_EVERY_MS) void this.ping();
		return this.up ? 'ok' : 'down';
	}

	async ping(): Promise<boolean> {
		this.lastPingAt = this.now();
		try {
			const response = await this.request('/ping', {}, PING_TIMEOUT_MS);
			await response.arrayBuffer();
			this.setUp(response.ok);
		} catch (error) {
			this.setUp(false, error);
		}
		return this.up;
	}

	private setUp(up: boolean, error?: unknown): void {
		if (up === this.up) return;
		this.up = up;
		this.log(up ? 'the spam filter is answering' : `the spam filter stopped answering, taking mail without a score: ${String(error ?? 'not ready')}`);
	}

	async check(raw: Buffer, envelope: InboundEnvelope, recipients: string[], mta: string): Promise<SpamVerdict | null> {
		const headers = new Headers({
			IP: headerValue(envelope.remoteIp),
			Helo: headerValue(envelope.helo),
			// A bounce has an empty sender, which is not the same as none given.
			From: `<${headerValue(envelope.from)}>`,
			'MTA-Name': headerValue(mta),
		});
		for (const recipient of recipients) headers.append('Rcpt', `<${headerValue(recipient)}>`);
		try {
			const response = await this.request('/checkv2', { method: 'POST', body: new Uint8Array(raw), headers }, CHECK_TIMEOUT_MS);
			if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 200)}`);
			const verdict = parseVerdict(await response.json());
			if (!verdict) throw new Error('an answer without an action and a score');
			this.setUp(true);
			return verdict;
		} catch (error) {
			this.log(`spam check failed, taking the message without a score: ${error instanceof Error ? error.message : String(error)}`);
			// One message it can't read is not an outage: the next ping says which it is.
			this.lastPingAt = -Infinity;
			return null;
		}
	}
}

/** Read a `/checkv2` answer. Exported for tests. */
export function parseVerdict(body: unknown): SpamVerdict | null {
	if (typeof body !== 'object' || body === null) return null;
	const { action, score, symbols } = body as { action?: unknown; score?: unknown; symbols?: unknown };
	if (typeof action !== 'string' || typeof score !== 'number' || !Number.isFinite(score)) return null;
	const hits = typeof symbols === 'object' && symbols !== null ? Object.values(symbols) : [];
	const reasons = hits
		.map((hit) => (typeof hit === 'object' && hit !== null ? (hit as { name?: unknown; score?: unknown; description?: unknown }) : {}))
		.filter((hit): hit is { name: string; score: number; description?: unknown } => typeof hit.name === 'string' && typeof hit.score === 'number' && hit.score > 0)
		.sort((a, b) => b.score - a.score)
		.map((hit) => (typeof hit.description === 'string' && hit.description ? hit.description : hit.name));
	return {
		// `greylist` and `soft reject` ask the sender to come back later. That needs a memory of who
		// already did, which this setup does not have, so such mail passes.
		action: action === 'reject' ? 'reject' : action === 'add header' || action === 'rewrite subject' ? 'mark' : 'pass',
		score: Math.round(score * 100) / 100,
		reasons,
	};
}
