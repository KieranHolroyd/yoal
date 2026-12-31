import type { EmailBounceClass, EmailEventKind, EmailMessageView } from './email.ts';

/**
 * Email → Troubleshoot (docs/EMAIL.md §9.1, D542): what a person needs to work out for themselves
 * why mail doesn't arrive. Every check says what it looked at, what that means in plain words, how
 * to fix it and who can. The judging here is pure; `packages/core/src/email-diagnosis.ts` gathers.
 */

/** `info` is worth knowing but not a problem; `unknown` could not be checked just now. */
export type EmailCheckState = 'pass' | 'warn' | 'fail' | 'unknown' | 'info';

export interface EmailCheck {
	id: string;
	label: string;
	state: EmailCheckState;
	/** One or two sentences: what was found and what it means. */
	summary: string;
	/** The raw evidence (a server's reply, the DNS answer), shown as it is. */
	evidence: string | null;
	/** What to do about it. */
	fix: string | null;
	/** The exact record to publish. */
	record: { type: 'TXT' | 'MX' | 'PTR' | 'A'; name: string; value: string; priority?: number } | null;
	/** Commands for the mail server's machine. Platform admins only. */
	command: string | null;
	/** The dashboard page where it is fixed. */
	link: { href: string; label: string } | null;
	affects: 'sending' | 'receiving' | 'both';
	/** Who can fix it: people in the organisation, or whoever runs the platform. */
	owner: 'org' | 'platform';
}

export interface EmailCheckGroup {
	id: string;
	title: string;
	description: string;
	checks: EmailCheck[];
}

export interface EmailVerdict {
	/** `off`: nothing is set up for it, so there is nothing to be wrong. */
	state: 'ok' | 'warn' | 'fail' | 'off';
	summary: string;
}

/** Mail from the last days that didn't get through, grouped by what went wrong. */
export interface EmailRecentProblem {
	status: EmailEventKind;
	bounceClass: EmailBounceClass | null;
	title: string;
	explanation: string;
	fix: string;
	/** Recipients affected. */
	count: number;
	lastAt: string;
	/** The latest one. */
	example: { messageId: string; address: string; response: string | null };
}

export interface EmailDiagnosis {
	checkedAt: string;
	sending: EmailVerdict;
	receiving: EmailVerdict;
	groups: EmailCheckGroup[];
	problems: EmailRecentProblem[];
	/** Days `problems` looks back. */
	problemDays: number;
}

export interface EmailAddressDiagnosis {
	address: string;
	checkedAt: string;
	/** Following mail to the address on its way in; null when its domain isn't one of the org's. */
	receiving: EmailCheck[] | null;
	/** Following mail the org sends to the address. */
	sending: EmailCheck[];
	/** The latest messages sent to it. */
	messages: EmailMessageView[];
}

export function emailCheck(
	base: Pick<EmailCheck, 'id' | 'label' | 'state' | 'summary' | 'affects'> & Partial<EmailCheck>,
): EmailCheck {
	return { evidence: null, fix: null, record: null, command: null, link: null, owner: 'org', ...base };
}

const things = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** One line for a set of checks: problems first, then what is only worth a look. */
export function emailVerdict(checks: readonly EmailCheck[], direction: 'sending' | 'receiving'): EmailVerdict {
	const relevant = checks.filter((check) => check.affects === 'both' || check.affects === direction);
	const failed = relevant.filter((check) => check.state === 'fail').length;
	const warned = relevant.filter((check) => check.state === 'warn').length;
	const unknown = relevant.filter((check) => check.state === 'unknown').length;
	if (failed > 0)
		return {
			state: 'fail',
			summary: `${things(failed, 'problem', 'problems')} to fix${warned > 0 ? `, ${things(warned, 'thing', 'things')} to look at` : ''}.`,
		};
	if (warned > 0) return { state: 'warn', summary: `Nothing is broken, but ${things(warned, 'thing needs', 'things need')} a look.` };
	if (unknown > 0) return { state: 'warn', summary: `No problems found, but ${things(unknown, 'check', 'checks')} couldn't be finished.` };
	return { state: 'ok', summary: 'No problems found.' };
}

/** What `yoal-mail` answered to `RCPT TO` for an address that is set up here. */
export function judgeRecipientReply(address: string, code: number, reply: string): Pick<EmailCheck, 'state' | 'summary' | 'evidence' | 'fix' | 'owner'> {
	const evidence = `${code} ${reply}`.trim();
	const say = (state: EmailCheckState, summary: string, fix: string | null, owner: EmailCheck['owner'] = 'org') => ({ state, summary, fix, owner, evidence });
	if (code >= 200 && code < 300) return say('pass', `The mail server takes mail for ${address}.`, null);
	if (/\b5\.1\.1\b/.test(reply))
		return say(
			'fail',
			`${address} is set up here, but the mail server says there is no such address. Senders get their mail back.`,
			'The mail server is working from old settings, or is an older version that cannot receive yet. Restarting it loads the current ones.',
			'platform',
		);
	if (/\b5\.2\.1\b/.test(reply)) return say('fail', `${address} is turned off, so its mail is refused.`, 'Turn it on under Addresses.');
	if (/no addresses set up/i.test(reply)) return say('warn', 'The mail server has no addresses for this domain yet. Senders keep trying.', 'If you just added the address, wait a minute and check again.');
	if (/\b4\.2\.2\b/.test(reply)) return say('fail', 'The inbox is full, so mail is put off. Senders keep trying for a few days.', 'Delete messages you no longer need.');
	if (/\b4\.2\.1\b/.test(reply)) return say('fail', `${address} only forwards, and nobody it forwards to can take mail now.`, 'Ask them to open the confirmation link, or keep a copy in the inbox.');
	if (/\b4\.3\.1\b/.test(reply)) return say('fail', 'The mail server is out of room, so mail is put off.', 'Free some disk space on the mail server.', 'platform');
	if (/\b4\.7\.0\b/.test(reply)) return say('unknown', 'The mail server is limiting how often it can be asked.', 'Check again in a minute.');
	if (code >= 500) return say('fail', `The mail server refuses mail for ${address}.`, null, 'platform');
	return say('warn', `The mail server puts mail for ${address} off for now. Senders keep trying.`, 'Check again in a minute.', 'platform');
}

interface Explanation {
	title: string;
	explanation: string;
	fix: string;
}

const BOUNCES: Record<EmailBounceClass, Explanation> = {
	'invalid-recipient': {
		title: 'The address does not exist',
		explanation: "The recipient's mail server says there is no such mailbox. The address is blocked from further sends, because repeated mail to dead addresses harms your reputation.",
		fix: 'Check the spelling. If the address works again, remove it under Suppressions.',
	},
	'bad-domain': {
		title: "The domain doesn't take mail",
		explanation: 'The part after the @ does not exist or has no mail server.',
		fix: 'Check the domain for typing mistakes, such as gmial.com.',
	},
	'mailbox-full': {
		title: "The recipient's mailbox is full",
		explanation: 'Their provider is not taking more mail for them.',
		fix: 'Nothing to change here. Reach them another way, or send again later.',
	},
	'message-too-large': {
		title: 'The message was too large',
		explanation: "It is over the size the recipient's server takes, usually because of attachments.",
		fix: 'Send a link to the file instead of attaching it.',
	},
	'spam-block': {
		title: 'Blocked as spam',
		explanation: "The recipient's server thinks the message or your server's address sends spam. The reply below often has a link about it.",
		fix: 'Make sure the SPF, DKIM, DMARC and reverse DNS checks pass, then ask the blocklist or provider named in the reply to take you off.',
	},
	policy: {
		title: "Refused by the recipient's rules",
		explanation: "The recipient's server has a rule against this message or sender.",
		fix: 'Read the reply below. The recipient, or whoever runs their mail, may have to allow you.',
	},
	auth: {
		title: 'The sender could not be verified',
		explanation: 'SPF, DKIM, DMARC or reverse DNS did not check out for the receiving server.',
		fix: 'Fix the SPF, DKIM, DMARC and reverse DNS checks that do not pass.',
	},
	throttled: {
		title: 'Sending too fast for the provider',
		explanation: 'The provider limits how much it takes from a sender it does not know well yet. Yoal slows down and tries again.',
		fix: 'Usually nothing: it sends itself. Raise your volume slowly.',
	},
	connection: {
		title: "Couldn't reach the recipient's server",
		explanation: 'The connection failed or was cut off. Yoal keeps trying.',
		fix: 'If this happens with every provider, outgoing port 25 is probably blocked where the mail server is hosted. Many hosts open it on request.',
	},
	protocol: {
		title: 'The servers did not understand each other',
		explanation: "The recipient's server gave an answer that does not fit the conversation.",
		fix: 'Try again. If it keeps happening with one provider, send them the reply below.',
	},
	expired: {
		title: 'Gave up after trying for days',
		explanation: "Every attempt was put off until Yoal stopped trying. The reply below is from the last one.",
		fix: 'Fix what the reply names, then send the message again.',
	},
	other: {
		title: 'Refused for another reason',
		explanation: "The recipient's server did not say something Yoal recognises.",
		fix: 'Read the reply below.',
	},
};

/** Why one recipient didn't get a message, in words. */
export function explainEmailFailure(status: EmailEventKind, bounceClass: EmailBounceClass | null, response: string | null): Explanation {
	if (status === 'suppressed')
		return {
			title: 'Not sent: the address is blocked',
			explanation: 'It bounced or complained before, or somebody blocked it, so Yoal does not send to it.',
			fix: 'If the address works again, remove it under Suppressions.',
		};
	if (status === 'complained')
		return {
			title: 'Marked as spam by the recipient',
			explanation: 'They pressed the spam button. Yoal does not send to them again, and too many complaints pause sending.',
			fix: 'Only mail people who asked for it, and make unsubscribing easy.',
		};
	if (status === 'rejected' && /mail node unavailable/i.test(response ?? ''))
		return {
			title: 'The mail server never picked it up',
			explanation: 'The message waited here until it was too old, because the mail server was offline or not running.',
			fix: 'Fix the mail server checks that do not pass, then send the message again.',
		};
	return BOUNCES[bounceClass ?? 'other'];
}

const STATE_WORD: Record<EmailCheckState, string> = { pass: 'OK', warn: 'LOOK', fail: 'PROBLEM', unknown: 'UNKNOWN', info: 'INFO' };

function checkLines(checks: readonly EmailCheck[]): string[] {
	return checks.flatMap((check) => [
		`[${STATE_WORD[check.state]}] ${check.label}: ${check.summary}`,
		...(check.evidence && check.state !== 'pass' ? [`    Found: ${check.evidence.replace(/\s*\n\s*/g, ' | ')}`] : []),
		...(check.fix && check.state !== 'pass' ? [`    Fix: ${check.fix}`] : []),
		...(check.record ? [`    Record: ${emailRecordLine(check.record)}`] : []),
	]);
}

export function emailRecordLine(record: NonNullable<EmailCheck['record']>): string {
	if (record.type === 'MX') return `${record.name}  MX  ${record.priority ?? 10} ${record.value}`;
	if (record.type === 'TXT') return `${record.name}  TXT  "${record.value}"`;
	return `${record.name}  ${record.type}  ${record.value}`;
}

/** The whole report as text, to send to whoever helps. */
export function emailDiagnosisText(report: EmailDiagnosis): string {
	return [
		`Yoal email check, ${report.checkedAt}`,
		`Sending: ${report.sending.summary}`,
		`Receiving: ${report.receiving.summary}`,
		...report.groups.flatMap((group) => ['', group.title, ...checkLines(group.checks)]),
		...(report.problems.length > 0
			? [
					'',
					`Mail that didn't get through (last ${report.problemDays} days)`,
					...report.problems.map((problem) => `${problem.count} x ${problem.title}${problem.example.response ? `: ${problem.example.response}` : ''}`),
				]
			: []),
	].join('\n');
}

export function emailAddressDiagnosisText(report: EmailAddressDiagnosis): string {
	return [
		`Yoal email check for ${report.address}, ${report.checkedAt}`,
		...(report.receiving ? ['', 'Mail coming in', ...checkLines(report.receiving)] : []),
		'',
		'Mail going out',
		...checkLines(report.sending),
	].join('\n');
}
