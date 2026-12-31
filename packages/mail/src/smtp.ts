import type { Readable } from 'node:stream';
import { SMTPServer, type SMTPServerOptions, type SMTPServerSession } from 'smtp-server';
import {
	EMAIL_MAX_INBOUND_BYTES,
	EMAIL_MAX_MESSAGE_BYTES,
	EMAIL_MAX_RECIPIENTS,
	HARD_BOUNCE_CLASSES,
	parseAddress,
	parseVerp,
	type EmailRejectCode,
	type MailHostnames,
} from '@yoal/contracts';
import { isRefusal, processInbound, resolveRecipient, type AcceptedRecipient, type AuthDnsResolver } from './inbound.ts';
import { headerFromAddress, newMessageId, prepareHeaders, signMessage, splitHeaders } from './message.ts';
import type { MailPolicy } from './policy.ts';
import { dsnOutcome, parseReport, textBounceOutcome } from './reports.ts';
import type { SpamChecker } from './spam.ts';
import type { EventInput, Spool } from './spool.ts';

/**
 * The three listeners (EMAIL.md §3.2):
 * - submission (587 STARTTLS, 465 implicit TLS): AUTH required, TLS before AUTH, policy in-process;
 * - inbound (25): our VERP bounce addresses, the report mailboxes, and the addresses set up on
 *   receiving domains (EMAIL.md §6); never a relay.
 */

export { newMessageId } from './message.ts';

export interface SmtpTls {
	key: Buffer;
	cert: Buffer;
}

interface SmtpError extends Error {
	responseCode?: number;
}

function smtpError(responseCode: number, message: string): SmtpError {
	const error: SmtpError = new Error(message);
	error.responseCode = responseCode;
	return error;
}

const REJECT_REPLY: Record<EmailRejectCode, number> = {
	email_paused: 550,
	sandbox_recipient: 550,
	from_not_verified: 550,
	from_not_allowed: 550,
	too_many_recipients: 452,
	no_recipients: 554,
	message_too_large: 552,
	daily_quota: 451,
	rate_limited: 451,
	all_suppressed: 550,
	invalid_address: 553,
};

function readStream(stream: Readable): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		stream.on('data', (chunk: Buffer) => chunks.push(chunk));
		stream.on('error', reject);
		stream.on('end', () => resolve(Buffer.concat(chunks)));
	});
}

const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

export interface SubmissionDeps {
	policy: MailPolicy;
	spool: Spool;
	hostname: () => string;
	onAccepted: () => void;
	now?: () => number;
	log?: (message: string) => void;
}

export function createSubmissionServer(deps: SubmissionDeps, tls: SmtpTls | null, secure: boolean): SMTPServer {
	const now = deps.now ?? Date.now;
	const options: SMTPServerOptions = {
		name: deps.hostname(),
		banner: 'Yoal mail submission',
		secure,
		...(tls ? { key: tls.key, cert: tls.cert } : {}),
		authMethods: ['PLAIN', 'LOGIN'],
		authOptional: false,
		allowInsecureAuth: false,
		size: EMAIL_MAX_MESSAGE_BYTES,
		maxClients: 200,
		socketTimeout: 120_000,
		disabledCommands: [],
		logger: false,
		onAuth(auth, _session, callback) {
			const credential = auth.username && auth.password ? deps.policy.authenticate(auth.username, auth.password) : null;
			if (!credential) return callback(smtpError(535, '5.7.8 Authentication credentials invalid'));
			callback(null, { user: credential.username });
		},
		onRcptTo(_address, session, callback) {
			if (session.envelope.rcptTo.length >= EMAIL_MAX_RECIPIENTS)
				return callback(smtpError(452, `4.5.3 At most ${EMAIL_MAX_RECIPIENTS} recipients per message`));
			callback();
		},
		onData(stream, session, callback) {
			void accept(stream, session)
				.then((reply) => callback(null, reply))
				.catch((error: SmtpError) => {
					if (!error.responseCode) deps.log?.(`submission failed: ${error.message}`);
					callback(error.responseCode ? error : smtpError(451, '4.3.0 Temporary failure, try again'));
				});
		},
	};

	async function accept(stream: Readable & { sizeExceeded?: boolean }, session: SMTPServerSession): Promise<string> {
		const raw = await readStream(stream);
		if (stream.sizeExceeded) throw smtpError(552, '5.3.4 Message too large');
		const state = deps.policy.state;
		if (!state) throw smtpError(451, '4.3.0 Mail service is starting, try again shortly');
		const username = typeof session.user === 'string' ? session.user : null;
		const credential = username ? state.credentials.find((entry) => entry.username === username) : null;
		if (!credential) throw smtpError(535, '5.7.8 Credential no longer valid');

		const header = splitHeaders(raw);
		const fromHeader = header.values.get('from');
		const from = fromHeader?.length === 1 ? headerFromAddress(fromHeader[0]) : null;
		if (!from) throw smtpError(550, '5.6.0 The message needs exactly one From: address');

		const recipients = session.envelope.rcptTo.map((entry) => entry.address);
		const decision = deps.policy.authorize(credential, { from, recipients, sizeBytes: raw.byteLength });
		if (!decision.ok) {
			const code = REJECT_REPLY[decision.code];
			throw smtpError(code, `${code >= 500 ? '5' : '4'}.7.1 ${decision.message}`);
		}
		const domain = deps.policy.domain(domainOf(from));
		if (!domain || domain.dkim.length === 0) throw smtpError(451, `4.3.0 No signing key for ${domainOf(from)} yet`);

		const messageId = newMessageId();
		const at = new Date(now());
		const signed = await signMessage(prepareHeaders(raw, messageId, from, at), domain);
		const suppressedEvents: EventInput[] = decision.suppressed.map((address) => ({
			kind: 'suppressed',
			messageId,
			orgId: credential.orgId,
			projectId: credential.projectId,
			recipient: address,
			recipientIndex: null,
			at: at.toISOString(),
			attempt: 0,
			severity: null,
			bounceClass: null,
			remoteHost: null,
			response: 'on the suppression list',
			tls: null,
			source: 'smtp',
			feedbackType: null,
			tags: {},
		}));
		const subject = header.values.get('subject')?.[0]?.slice(0, 998) ?? null;
		deps.spool.accept(
			{ id: messageId, orgId: credential.orgId, projectId: credential.projectId, from, subject, source: 'smtp', tags: {} },
			signed,
			decision.deliver,
			suppressedEvents,
			at.getTime(),
		);
		deps.policy.record(credential.orgId);
		deps.onAccepted();
		return `2.0.0 Queued as ${messageId}`;
	}

	return new SMTPServer(options);
}

export interface InboundDeps {
	policy: MailPolicy;
	spool: Spool;
	hostnames: () => MailHostnames | null;
	/** SPF, DKIM and DMARC lookups. */
	resolver: AuthDnsResolver;
	/** The spam filter, or null while it is off. */
	spamFilter?: () => SpamChecker | null;
	/** Forwards were queued. */
	onAccepted: () => void;
	/** Received bytes waiting for the control plane before new mail is deferred. */
	maxPendingBytes?: number;
	now?: () => number;
	log?: (message: string) => void;
}

/**
 * How port 25 introduces itself: the name the node's reverse DNS gives, which is what mail checkers
 * compare the greeting with (EMAIL.md §2).
 */
export function greetingName(names: MailHostnames | null): string {
	return names?.helo ?? 'localhost';
}

/** Recipients of one inbound transaction; the sender retries the rest in another. */
const MAX_INBOUND_RECIPIENTS = 20;
/** Unknown addresses one connection may try, so nobody can list a domain's addresses cheaply. */
const MAX_REFUSED_RECIPIENTS = 20;
/** Messages one IP may send a minute; past it, senders are told to come back. */
const MAX_MESSAGES_PER_IP_MINUTE = 300;
const MAX_PENDING_INBOUND_BYTES = 2 * 1024 * 1024 * 1024;

const REPORT_MAILBOXES = new Set(['fbl', 'abuse', 'postmaster', 'dmarc']);

/**
 * Port 25. Accepts mail only for VERP bounce addresses, the report mailboxes on our own
 * hostnames, and addresses set up on receiving domains (D538); everything else is refused at
 * RCPT, so the node is never a relay (EMAIL.md §12).
 */
export function createInboundServer(deps: InboundDeps, tls: SmtpTls | null): SMTPServer {
	const now = deps.now ?? Date.now;
	const ourHosts = () => {
		const names = deps.hostnames();
		return names ? new Set([names.bounce, names.mx, names.helo].map((name) => name.toLowerCase())) : new Set<string>();
	};
	const isReport = (address: string): boolean => {
		const parsed = parseAddress(address);
		const names = deps.hostnames();
		if (!parsed || !names) return false;
		if (parsed.domain === names.bounce.toLowerCase() && parseVerp(parsed.address, names.bounce)) return true;
		return ourHosts().has(parsed.domain) && REPORT_MAILBOXES.has(parsed.local.toLowerCase());
	};
	const refusedPerSession = new WeakMap<SMTPServerSession, number>();
	let perIp = new Map<string, number>();
	let perIpMinute = 0;
	const overRate = (ip: string): boolean => {
		const minute = Math.floor(now() / 60_000);
		if (minute !== perIpMinute) {
			perIp = new Map();
			perIpMinute = minute;
		}
		const count = (perIp.get(ip) ?? 0) + 1;
		perIp.set(ip, count);
		return count > MAX_MESSAGES_PER_IP_MINUTE;
	};

	return new SMTPServer({
		// The state arrives after the listener is up; `MailServer.loadState` puts the real name in.
		name: greetingName(deps.hostnames()),
		banner: 'Yoal mail',
		...(tls ? { key: tls.key, cert: tls.cert } : {}),
		authOptional: true,
		disabledCommands: ['AUTH'],
		size: EMAIL_MAX_INBOUND_BYTES,
		maxClients: 200,
		socketTimeout: 120_000,
		logger: false,
		onMailFrom(_address, session, callback) {
			if (overRate(session.remoteAddress)) return callback(smtpError(451, '4.7.0 Too many messages from this address, try again in a minute'));
			callback();
		},
		onRcptTo(address, session, callback) {
			if (isReport(address.address)) return callback();
			const refused = refusedPerSession.get(session) ?? 0;
			if (refused >= MAX_REFUSED_RECIPIENTS) return callback(smtpError(421, '4.7.0 Too many unknown recipients'));
			const recipient = resolveRecipient(deps.policy, address.address);
			if (!recipient) {
				refusedPerSession.set(session, refused + 1);
				return callback(smtpError(550, '5.1.1 No such user here'));
			}
			if (isRefusal(recipient)) {
				if (recipient.code >= 500) refusedPerSession.set(session, refused + 1);
				return callback(smtpError(recipient.code, recipient.message));
			}
			if (session.envelope.rcptTo.length >= MAX_INBOUND_RECIPIENTS)
				return callback(smtpError(452, `4.5.3 At most ${MAX_INBOUND_RECIPIENTS} recipients per message`));
			if (deps.spool.receivedCounts().bytes >= (deps.maxPendingBytes ?? MAX_PENDING_INBOUND_BYTES))
				return callback(smtpError(452, '4.3.1 Out of storage, try again later'));
			callback();
		},
		onData(stream, session, callback) {
			void readStream(stream)
				.then(async (raw) => {
					if ((stream as { sizeExceeded?: boolean }).sizeExceeded) throw smtpError(552, '5.3.4 Message too large');
					const addresses = session.envelope.rcptTo.map((entry) => entry.address);
					const reports = addresses.filter(isReport);
					const mail = addresses.filter((address) => !isReport(address));
					// Mail first: a refusal must reach the sender before anything is counted.
					if (mail.length > 0) await handleMail(raw, mail, session);
					// Never bounce a bounce: log and accept rather than generate backscatter.
					if (reports.length > 0)
						await handleReport(raw, reports).catch((error: Error) => deps.log?.(`inbound report not understood: ${error.message}`));
					callback(null, '2.0.0 Thanks');
				})
				.catch((error: SmtpError) => {
					if (error.responseCode) return callback(error);
					deps.log?.(`receiving failed: ${error.message}`);
					callback(smtpError(451, '4.3.0 Temporary failure, try again'));
				});
		},
	});

	/** Mail for addresses on receiving domains (EMAIL.md §6): checked, then stored before the `250`. */
	async function handleMail(raw: Buffer, addresses: string[], session: SMTPServerSession): Promise<void> {
		const hostnames = deps.hostnames();
		if (!hostnames) throw smtpError(451, '4.3.0 Mail service is starting, try again shortly');
		const recipients: AcceptedRecipient[] = [];
		const seen = new Set<string>();
		for (const address of addresses) {
			if (seen.has(address.toLowerCase())) continue;
			seen.add(address.toLowerCase());
			// The state may have moved since RCPT.
			const recipient = resolveRecipient(deps.policy, address);
			if (!recipient) throw smtpError(451, '4.3.0 Temporary failure, try again');
			if (isRefusal(recipient)) throw smtpError(recipient.code, recipient.message);
			recipients.push(recipient);
		}
		const outcome = await processInbound(
			raw,
			{
				from: session.envelope.mailFrom ? session.envelope.mailFrom.address : '',
				remoteIp: session.remoteAddress.replace(/^::ffff:/i, ''),
				helo: session.hostNameAppearsAs || '',
				protocol: session.transmissionType || 'SMTP',
			},
			recipients,
			{ hostnames, resolver: deps.resolver, spamFilter: deps.spamFilter?.() ?? null, now, ...(deps.log ? { log: deps.log } : {}) },
		);
		if (!outcome.ok) throw smtpError(outcome.refusal.code, outcome.refusal.message);
		deps.spool.receive(outcome.received, outcome.forwards, now());
		if (outcome.forwards.length > 0) deps.onAccepted();
	}

	async function handleReport(raw: Buffer, rcpts: string[]): Promise<void> {
		const names = deps.hostnames();
		if (!names) return;
		const verp = rcpts.map((rcpt) => parseVerp(rcpt, names.bounce)).find((value) => value !== null) ?? null;
		const report = await parseReport(raw);
		const at = new Date(now()).toISOString();

		if (report.kind === 'arf') {
			const messageId = report.yoalId ?? verp?.messageId ?? null;
			const sent = messageId ? deps.spool.sent(messageId, verp && verp.messageId === messageId ? verp.recipientIndex : null) : null;
			if (!sent) {
				deps.log?.(`complaint report for an unknown message (${messageId ?? 'no id'})`);
				return;
			}
			deps.policy.suppress(sent.orgId, sent.address);
			deps.spool.emit({
				kind: 'complained',
				messageId: sent.messageId,
				orgId: sent.orgId,
				projectId: sent.projectId,
				recipient: sent.address,
				recipientIndex: sent.index,
				at,
				attempt: 0,
				severity: null,
				bounceClass: null,
				remoteHost: null,
				response: report.sourceIp ? `reported from ${report.sourceIp}` : null,
				tls: null,
				source: 'inbound',
				feedbackType: report.feedbackType,
				tags: sent.tags,
			});
			return;
		}

		if (!verp) return; // Mail to postmaster/abuse that isn't a report: accepted and dropped.
		const sent = deps.spool.sent(verp.messageId, verp.recipientIndex);
		if (!sent) {
			deps.log?.(`bounce for an unknown message ${verp.messageId}`);
			return;
		}
		let outcome = null;
		let response: string | null = null;
		if (report.kind === 'dsn') {
			const block =
				report.recipients.find((entry) => entry.finalRecipient?.toLowerCase() === sent.address.toLowerCase()) ??
				report.recipients[0];
			if (block) {
				outcome = dsnOutcome(block);
				response = [block.status, block.diagnostic].filter(Boolean).join(' ') || null;
			} else {
				outcome = textBounceOutcome(report.fallbackText);
				response = report.fallbackText.slice(0, 1000);
			}
		} else {
			outcome = textBounceOutcome(report.text);
			response = report.text.trim().slice(0, 1000);
		}
		if (!outcome || outcome.kind !== 'permanent') return; // delayed / delivered notices
		if (HARD_BOUNCE_CLASSES.has(outcome.bounceClass)) deps.policy.suppress(sent.orgId, sent.address);
		deps.spool.emit({
			kind: 'bounced',
			messageId: sent.messageId,
			orgId: sent.orgId,
			projectId: sent.projectId,
			recipient: sent.address,
			recipientIndex: sent.index,
			at,
			attempt: 0,
			severity: 'hard',
			bounceClass: outcome.bounceClass,
			remoteHost: null,
			response: response?.replace(/\s+/g, ' ').trim().slice(0, 1000) ?? null,
			tls: null,
			source: 'inbound',
			feedbackType: null,
			tags: sent.tags,
		});
	}
}
