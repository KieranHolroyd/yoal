import { describe, expect, test } from 'bun:test';
import { emailCheck, emailDiagnosisText, emailRecordLine, emailVerdict, explainEmailFailure, judgeRecipientReply, type EmailCheckState } from './email-diagnosis.ts';

// The judging behind Email → Troubleshoot (docs/EMAIL.md §9.1, D542).

const check = (state: EmailCheckState, affects: 'sending' | 'receiving' | 'both' = 'both') => emailCheck({ id: state, label: state, state, affects, summary: 'x' });

test('a verdict counts only its own direction, and notes are not problems', () => {
	expect(emailVerdict([check('pass'), check('info'), check('fail', 'sending')], 'receiving')).toEqual({ state: 'ok', summary: 'No problems found.' });
	expect(emailVerdict([check('fail'), check('warn'), check('warn')], 'sending')).toEqual({ state: 'fail', summary: '1 problem to fix, 2 things to look at.' });
	expect(emailVerdict([check('warn'), check('unknown')], 'sending').state).toBe('warn');
	expect(emailVerdict([check('unknown')], 'sending')).toEqual({ state: 'warn', summary: "No problems found, but 1 check couldn't be finished." });
});

describe("the mail server's answers", () => {
	// The replies are the ones packages/mail/src/smtp.ts gives.
	test.each([
		[250, 'ok', 'pass', 'org'],
		[550, '5.1.1 No such user here', 'fail', 'platform'],
		[550, '5.2.1 This address is turned off', 'fail', 'org'],
		[452, '4.2.2 Mailbox full', 'fail', 'org'],
		[450, '4.2.1 Nobody to deliver to', 'fail', 'org'],
		[452, '4.3.1 Insufficient storage', 'fail', 'platform'],
		[421, '4.7.0 Too many connections', 'unknown', 'org'],
		[554, 'what', 'fail', 'platform'],
		[451, 'what', 'warn', 'platform'],
	])('%i %s', (code, reply, state, owner) => {
		expect(judgeRecipientReply('a@x.test', code, reply)).toMatchObject({ state, owner, evidence: `${code} ${reply}` } as never);
	});
});

test('failures are explained by status first, then by the kind of bounce', () => {
	expect(explainEmailFailure('suppressed', null, null).title).toContain('blocked');
	expect(explainEmailFailure('complained', 'spam-block', null).title).toContain('spam by the recipient');
	expect(explainEmailFailure('rejected', null, 'mail node unavailable').title).toContain('never picked it up');
	expect(explainEmailFailure('bounced', 'mailbox-full', '552 full').title).toContain('full');
	expect(explainEmailFailure('bounced', null, null).title).toContain('another reason');
});

test('the report as text has the problems with their fixes and records', () => {
	const record = { type: 'MX' as const, name: 'x.test', value: 'in.yoal.test', priority: 5 };
	expect(emailRecordLine(record)).toBe('x.test  MX  5 in.yoal.test');
	const text = emailDiagnosisText({
		checkedAt: '2026-12-31T10:00:00.000Z',
		sending: { state: 'ok', summary: 'Fine.' },
		receiving: { state: 'fail', summary: 'Bad.' },
		groups: [{ id: 'g', title: 'x.test', description: '', checks: [check('pass'), emailCheck({ id: 'mx', label: 'MX', state: 'fail', affects: 'receiving', summary: 'No MX.', evidence: 'a\nb', fix: 'Publish it.', record })] }],
		problems: [],
		problemDays: 7,
	});
	expect(text).toContain('[OK] pass: x');
	expect(text).toContain('[PROBLEM] MX: No MX.\n    Found: a | b\n    Fix: Publish it.\n    Record: x.test  MX  5 in.yoal.test');
	expect(text).not.toContain("didn't get through");
});
