import { randomUUID } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { authenticate, type AuthenticateResult } from 'mailauth';
import { simpleParser } from 'mailparser';
import {
	EMAIL_INBOUND_ID_PREFIX,
	EMAIL_SPAM_REASON_LENGTH,
	EMAIL_SPAM_REASONS,
	matchEmailRoute,
	parseAddress,
	type EmailAuthResult,
	type MailHostnames,
	type MailInbound,
	type MailStateRoute,
} from '@yoal/contracts';
import type { SpamChecker, SpamVerdict } from './spam.ts';
import { headerFields, headerFromAddress, newMessageId, signMessage, splitHeaders } from './message.ts';
import type { MailDomain, MailPolicy } from './policy.ts';
import type { ReceivedForward, ReceivedMessage } from './spool.ts';

/**
 * Receiving (EMAIL.md §6, D538): which addresses exist, the checks a message passes before it is
 * accepted, and what each accepted message becomes: an entry for the control plane (with its body
 * when it is kept) and a queued message per forward.
 */

/** DNS lookups for SPF, DKIM and DMARC, as mailauth asks for them. */
export type AuthDnsResolver = (name: string, type: string) => Promise<string[][] | string[]>;

export function systemAuthResolver(): AuthDnsResolver {
	const resolver = new Resolver({ timeout: 4000, tries: 2 });
	return (name, type) => resolver.resolve(name, type) as Promise<string[][] | string[]>;
}

/** Longest the sender checks may take before the message is judged without them. */
const AUTH_TIMEOUT_MS = 20_000;
/** More hops than this is a loop (RFC 5321 §6.3). */
const MAX_RECEIVED_HOPS = 30;
const SNIPPET_LENGTH = 200;

export interface Refusal {
	code: number;
	message: string;
}

export interface AcceptedRecipient {
	/** The envelope recipient, domain lowercased. */
	address: string;
	domain: MailDomain;
	route: MailStateRoute;
	/** Targets that can take mail now: confirmed and not suppressed. */
	forwardTo: string[];
}

/**
 * Decide one `RCPT TO`. `null` means the domain is not ours to receive for. Anything that is only
 * wrong for now (no address yet, a full inbox, no confirmed forward) is a 4xx, so the sender keeps
 * the message and tries again instead of telling its author it failed.
 */
export function resolveRecipient(policy: MailPolicy, address: string): AcceptedRecipient | Refusal | null {
	const parsed = parseAddress(address);
	if (!parsed) return null;
	const domain = policy.domain(parsed.domain);
	if (!domain?.receiving) return null;
	const routes = policy.routes(domain.name);
	if (routes.length === 0) return { code: 451, message: '4.2.1 This domain has no addresses set up yet, try again later' };
	const route = matchEmailRoute(routes, parsed.local);
	if (!route) return { code: 550, message: '5.1.1 No such user here' };
	if (!route.enabled) return { code: 550, message: '5.2.1 This address is switched off' };
	const org = policy.org(domain.orgId);
	if (route.keep && org?.inboxFull) return { code: 452, message: '4.2.2 The mailbox is full, try again later' };
	const forwardTo = org && org.state !== 'paused' ? route.forwardTo.filter((target) => !policy.isSuppressed(domain.orgId, target)) : [];
	if (!route.keep && forwardTo.length === 0) return { code: 450, message: '4.2.1 This address cannot take mail right now, try again later' };
	return { address: parsed.address, domain, route, forwardTo };
}

export function isRefusal(value: AcceptedRecipient | Refusal): value is Refusal {
	return 'code' in value;
}

export interface InboundEnvelope {
	from: string;
	remoteIp: string;
	helo: string;
	/** `ESMTPS`, `SMTP`… as the session negotiated it. */
	protocol: string;
}

export interface ProcessDeps {
	hostnames: MailHostnames;
	resolver: AuthDnsResolver;
	/** Scores the message, or null while the spam filter is off (EMAIL.md §6.2). */
	spamFilter?: SpamChecker | null;
	now: () => number;
	log?: (message: string) => void;
}

export type InboundOutcome =
	| { ok: true; received: ReceivedMessage[]; forwards: ReceivedForward[] }
	| { ok: false; refusal: Refusal };

const lower = (value: string) => value.toLowerCase();

/** Check a message and work out what to store and forward. Nothing is written here. */
export async function processInbound(
	raw: Buffer,
	envelope: InboundEnvelope,
	recipients: AcceptedRecipient[],
	deps: ProcessDeps,
): Promise<InboundOutcome> {
	const header = splitHeaders(raw);
	const deliveredTo = new Set((header.values.get('delivered-to') ?? []).map(lower));
	const fresh = recipients.filter((recipient) => !deliveredTo.has(lower(recipient.address)));
	if (fresh.length === 0 || (header.values.get('received')?.length ?? 0) > MAX_RECEIVED_HOPS)
		return { ok: false, refusal: { code: 554, message: '5.4.6 Mail loop detected' } };

	const sealer = fresh.find((recipient) => recipient.forwardTo.length > 0 && recipient.domain.dkim.length > 0)?.domain;
	const auth = await check(raw, envelope, sealer, deps);
	const verdict = judge(auth);
	if (verdict.refusal) return { ok: false, refusal: verdict.refusal };
	// Null when the filter is off or did not answer: mail is never turned away for want of a score.
	const scan: SpamVerdict | null = (await deps.spamFilter?.check(raw, envelope, fresh.map((recipient) => recipient.address), deps.hostnames.mx)) ?? null;
	if (scan?.action === 'reject') return { ok: false, refusal: { code: 550, message: '5.7.1 Refused as spam' } };
	const spam = verdict.spam || scan?.action === 'mark';

	const from = headerFromAddress(header.values.get('from')?.[0]);
	const spamReasons = [
		...(verdict.spam ? [`Failed the checks ${(from ?? '').split('@').at(-1) || 'its sender'} asks for (DMARC)`] : []),
		...(scan?.action === 'mark' ? scan.reasons : []),
	]
		.map((reason) => oneLine(reason, EMAIL_SPAM_REASON_LENGTH))
		.slice(0, EMAIL_SPAM_REASONS);
	const summary = await summarise(raw, header.values);
	const at = new Date(deps.now());
	const receivedAt = at.toISOString();
	const cleaned = stripOurHeaders(raw, deps.hostnames.mx);
	const authHeaders = auth ? headerFields(auth.headers) : [];

	const received: ReceivedMessage[] = [];
	const forwards: ReceivedForward[] = [];
	const forwarded = new Set<string>();
	for (const recipient of fresh) {
		const id = `${EMAIL_INBOUND_ID_PREFIX}${randomUUID().replace(/-/g, '')}`;
		const trace = `Received: from ${token(envelope.helo)} ([${token(envelope.remoteIp)}])\r\n\tby ${deps.hostnames.mx} with ${token(envelope.protocol)} id ${id}\r\n\tfor <${recipient.address}>; ${at.toUTCString().replace('GMT', '+0000')}`;
		const head = [`Delivered-To: ${recipient.address}`, ...authHeaders, trace];
		// Suspicious mail is never passed on under our name: it waits in the inbox.
		const targets = spam ? [] : recipient.forwardTo;
		const keep = recipient.route.keep || spam;
		const orgId = recipient.domain.orgId;
		received.push({
			meta: {
				id,
				orgId,
				domain: recipient.domain.name,
				routeId: recipient.route.id,
				recipient: recipient.address,
				envelopeFrom: envelope.from.slice(0, 400),
				from: from ?? '',
				...summary,
				sizeBytes: raw.byteLength,
				receivedAt,
				spf: verdict.spf,
				dkim: verdict.dkim,
				dmarc: verdict.dmarc,
				spam,
				spamScore: scan?.score ?? null,
				spamReasons,
				keep,
				forwardedTo: targets,
			} satisfies MailInbound,
			body: keep ? join([`Return-Path: <${printable(envelope.from)}>`, ...head], cleaned) : null,
		});
		// Two of the org's addresses that forward to the same place send it one copy.
		const pending = targets.filter((target) => !forwarded.has(`${orgId}\0${lower(target)}`));
		if (pending.length === 0) continue;
		for (const target of pending) forwarded.add(`${orgId}\0${lower(target)}`);
		const messageId = newMessageId();
		forwards.push({
			id: messageId,
			orgId,
			// The log names our address, not the sender's subject: message text is for `email:inbox` only.
			from: recipient.address,
			subject: `Forwarded from ${recipient.address}`,
			recipients: pending,
			body: await forwardBody(cleaned, head, messageId, recipient, from, verdict.rewriteFrom),
		});
	}
	return { ok: true, received, forwards };
}

async function check(raw: Buffer, envelope: InboundEnvelope, sealer: MailDomain | undefined, deps: ProcessDeps): Promise<AuthenticateResult | null> {
	const key = sealer?.dkim[0];
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			authenticate(raw, {
				ip: envelope.remoteIp,
				helo: envelope.helo,
				sender: envelope.from,
				mta: deps.hostnames.mx,
				resolver: deps.resolver,
				disableBimi: true,
				...(sealer && key ? { seal: { signingDomain: sealer.name, selector: key.selector, privateKey: key.privateKey, algorithm: key.algorithm } } : {}),
			}),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('timed out')), AUTH_TIMEOUT_MS);
			}),
		]);
	} catch (error) {
		deps.log?.(`sender checks failed: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	} finally {
		clearTimeout(timer);
	}
}

interface Verdict {
	spf: EmailAuthResult;
	dkim: EmailAuthResult;
	dmarc: EmailAuthResult;
	spam: boolean;
	/** The From: domain enforces DMARC and only SPF vouched for it, which a forward cannot keep. */
	rewriteFrom: boolean;
	refusal: Refusal | null;
}

const result = (value: string | undefined): EmailAuthResult => (value === 'temperr' ? 'temperror' : ((value ?? 'none') as EmailAuthResult));

function judge(auth: AuthenticateResult | null): Verdict {
	if (!auth) return { spf: 'none', dkim: 'none', dmarc: 'none', spam: false, rewriteFrom: false, refusal: null };
	const spf = auth.spf ? result(auth.spf.status.result) : 'none';
	const signatures = auth.dkim.results.map((entry) => result(entry.status.result));
	const dkim = signatures.includes('pass') ? 'pass' : (signatures[0] ?? 'none');
	const dmarc = auth.dmarc ? result(auth.dmarc.status.result) : 'none';
	const policy = auth.dmarc ? auth.dmarc.policy : undefined;
	const enforced = policy === 'quarantine' || policy === 'reject';
	const failed = dmarc === 'fail' && enforced;
	// A lookup that failed for now may be the one that would have passed.
	if (failed && (spf === 'temperror' || signatures.includes('temperror')))
		return { spf, dkim, dmarc, spam: false, rewriteFrom: false, refusal: { code: 451, message: '4.7.0 Could not check the sender right now, try again later' } };
	return {
		spf,
		dkim,
		dmarc,
		spam: failed && policy === 'quarantine',
		rewriteFrom: enforced && !(auth.dmarc && auth.dmarc.alignment?.dkim.result),
		refusal: failed && policy === 'reject' ? { code: 550, message: "5.7.1 Refused by the sender domain's DMARC policy" } : null,
	};
}

/** What a list shows without opening the message. A message we cannot parse still arrives. */
async function summarise(raw: Buffer, values: Map<string, string[]>): Promise<Pick<MailInbound, 'fromName' | 'subject' | 'snippet' | 'attachments'>> {
	try {
		const parsed = await simpleParser(raw, { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true });
		const text = parsed.text ?? (parsed.html ? htmlText(parsed.html) : '');
		return {
			fromName: oneLine(parsed.from?.value[0]?.name ?? '', 200),
			subject: oneLine(parsed.subject ?? '', 998),
			snippet: oneLine(text.slice(0, 4000), SNIPPET_LENGTH),
			attachments: parsed.attachments.filter((attachment) => !attachment.related).length,
		};
	} catch {
		return { fromName: '', subject: oneLine(values.get('subject')?.[0] ?? '', 998), snippet: '', attachments: 0 };
	}
}

/** Rough text of an HTML-only message, for the one-line preview. */
function htmlText(html: string): string {
	return html
		.slice(0, 50_000)
		.replace(/<(style|script|head|title)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/&nbsp;|&#160;|&zwnj;/gi, ' ')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&amp;/gi, '&');
}

function oneLine(value: string, max: number): string {
	// eslint-disable-next-line no-control-regex
	return [...value.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()].slice(0, max).join('').slice(0, max);
}

/** A value safe inside a header we write: visible ASCII only. */
const printable = (value: string) => value.replace(/[^\x21-\x7e]/g, '').slice(0, 400);
const token = (value: string) => value.replace(/[^A-Za-z0-9.:_-]/g, '').slice(0, 255) || 'unknown';

function join(head: string[], raw: Buffer): Buffer {
	return Buffer.concat([Buffer.from(`${head.join('\r\n')}\r\n`, 'latin1'), raw]);
}

/** Drop headers only this server may write: our trace headers and results claiming to be ours. */
function stripOurHeaders(raw: Buffer, authservId: string): Buffer {
	const { head, body } = splitHeaders(raw);
	const ours = authservId.toLowerCase();
	const kept = headerFields(head).filter((field) => {
		if (/^(x-yoal-[^:]*|return-path)\s*:/i.test(field)) return false;
		const results = /^authentication-results\s*:\s*([^\s;]+)/i.exec(field);
		return results?.[1]?.toLowerCase() !== ours;
	});
	return Buffer.concat([Buffer.from(`${kept.join('\r\n')}\r\n\r\n`, 'latin1'), body]);
}

/**
 * The copy a forward sends. The sender's From and DKIM signature are kept, with an ARC seal so the
 * next server can see what we checked. When only SPF vouched for the sender and its domain enforces
 * DMARC, the copy would be refused, so it goes out from the receiving address, signed by its domain,
 * with replies still going to the sender.
 */
async function forwardBody(
	cleaned: Buffer,
	head: string[],
	messageId: string,
	recipient: AcceptedRecipient,
	from: string | null,
	rewrite: boolean,
): Promise<Buffer> {
	const trace = `X-Yoal-Id: ${messageId}`;
	if (!rewrite || recipient.domain.dkim.length === 0) return join([trace, ...head], cleaned);
	const { head: original, body, values } = splitHeaders(cleaned);
	const kept = headerFields(original).filter((field) => !/^from\s*:/i.test(field));
	const sender = from ? from.replace('@', ' at ') : 'Unknown sender';
	const added = [
		`From: "${sender.replace(/["\\]/g, '')} via ${recipient.domain.name}" <${recipient.address}>`,
		...(from && !values.has('reply-to') ? [`Reply-To: <${from}>`] : []),
	];
	const rewritten = Buffer.concat([Buffer.from(`${[...added, ...kept].join('\r\n')}\r\n\r\n`, 'latin1'), body]);
	const signed = await signMessage(rewritten, recipient.domain);
	return join([trace, ...head.filter((field) => !/^arc-/i.test(field))], signed);
}
