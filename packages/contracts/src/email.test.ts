import { describe, expect, test } from 'bun:test';
import { deliverabilityChecks, dmarcMatchesStage, dmarcRampStep, emailSendSchema, suggestedDmarc, type DeliverabilityInput } from './email.ts';

describe('emailSendSchema', () => {
	const base = { from: 'hi@example.com', to: ['a@b.org'], subject: 'Hello', text: 'x' };
	test('refuses header injection and reserved headers', () => {
		expect(emailSendSchema.safeParse({ ...base, subject: 'a\r\nBcc: x@y.z' }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { 'X-Ok': 'a\nb' } }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { From: 'x@y.z' } }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { 'X-Yoal-Org': 'x' } }).success).toBe(false);
		expect(emailSendSchema.safeParse({ ...base, headers: { 'X-Campaign': 'spring' } }).success).toBe(true);
	});
});

describe('deliverability checks (D417)', () => {
	const base: DeliverabilityInput = {
		domain: 'acme.test',
		include: 'include:_spf.mail.test',
		dkim: { name: 'skf202612._domainkey.acme.test', value: 'v=DKIM1; k=rsa; p=KEY', publicKey: 'KEY', found: ['v=DKIM1; k=rsa; p=KEY'] },
		apexTxt: ['v=spf1 include:_spf.mail.test ~all'],
		dmarcTxt: ['v=DMARC1; p=quarantine; rua=mailto:dmarc@acme.test'],
		mx: [{ exchange: 'mx.google.com.', priority: 1 }],
		receiving: false,
		mxHost: 'mx.mail.test',
		ptr: { ip: '203.0.113.7', names: ['mx1.mail.test.'], expected: 'mx1.mail.test' },
		rampStage: null,
	};
	const byKey = (input: DeliverabilityInput) => Object.fromEntries(deliverabilityChecks(input).map((check) => [check.key, check]));

	test('a healthy domain passes everything', () => {
		expect(Object.values(byKey(base)).map((check) => check.state)).toEqual(['pass', 'pass', 'pass', 'pass', 'pass']);
	});

	test('each failure carries the exact record that fixes it', () => {
		const checks = byKey({
			...base,
			apexTxt: ['v=spf1 include:_spf.google.com -all'],
			dkim: { ...base.dkim, found: [] },
			dmarcTxt: [],
			mx: [],
			ptr: { ...base.ptr, names: ['static.203-0-113-7.host.example.'] },
		});
		expect(checks.spf).toMatchObject({ state: 'fail', fix: { type: 'TXT', name: 'acme.test', value: 'v=spf1 include:_spf.google.com include:_spf.mail.test -all' } });
		expect(checks.dkim).toMatchObject({ state: 'fail', fix: { name: 'skf202612._domainkey.acme.test', value: 'v=DKIM1; k=rsa; p=KEY' } });
		expect(checks.dmarc).toMatchObject({ state: 'fail', fix: { name: '_dmarc.acme.test', value: 'v=DMARC1; p=none; rua=mailto:dmarc@acme.test' } });
		expect(checks.ptr).toMatchObject({ state: 'fail', fix: { type: 'PTR', name: '203.0.113.7', value: 'mx1.mail.test' } });
		expect(checks.ptr!.fixNote).toContain('server provider');
		expect(checks.mx!.state).toBe('warn');
	});

	test('two SPF records fail; p=none warns; a receiving domain needs our MX', () => {
		const checks = byKey({
			...base,
			apexTxt: ['v=spf1 -all', 'v=spf1 include:_spf.mail.test ~all'],
			dmarcTxt: ['v=DMARC1; p=none'],
			receiving: true,
		});
		expect(checks.spf!.summary).toContain('More than one');
		expect(checks.dmarc!.state).toBe('warn');
		expect(checks.mx).toMatchObject({ state: 'fail', fix: { type: 'MX', name: 'acme.test', value: 'mx.mail.test', priority: 10 } });
	});

	test('during a ramp the DMARC fix is the stage record', () => {
		const checks = byKey({ ...base, dmarcTxt: ['v=DMARC1; p=none'], rampStage: 1 });
		expect(checks.dmarc).toMatchObject({ state: 'warn', fix: { value: 'v=DMARC1; p=quarantine; pct=25; rua=mailto:dmarc@acme.test' } });
	});
});

describe('DMARC ramp (D418)', () => {
	const day = 86_400_000;
	const step = (overrides: Partial<Parameters<typeof dmarcRampStep>[0]> = {}) =>
		dmarcRampStep({ stage: 1, stageAt: 0, days: 7, now: 7 * day, published: [suggestedDmarc('acme.test', 1)], spfOk: true, dkimOk: true, ...overrides });

	test('stages and matching', () => {
		expect(suggestedDmarc('acme.test')).toBe('v=DMARC1; p=none; rua=mailto:dmarc@acme.test');
		expect(suggestedDmarc('acme.test', 3)).toBe('v=DMARC1; p=quarantine; rua=mailto:dmarc@acme.test');
		expect(dmarcMatchesStage('v=DMARC1; p=quarantine; pct=50; rua=mailto:x@y.z', 2)).toBe(true);
		expect(dmarcMatchesStage('v=DMARC1; p=quarantine', 2)).toBe(false);
		expect(dmarcMatchesStage('v=DMARC1; p=quarantine', 3)).toBe(true);
	});

	test('advances only when published, aligned and due; stops at the last stage', () => {
		expect(step()).toEqual({ advance: true, waiting: null });
		expect(step({ now: 6 * day })).toEqual({ advance: false, waiting: null });
		expect(step({ published: [suggestedDmarc('acme.test', 0)] }).waiting).toContain('Public DNS');
		expect(step({ dkimOk: false }).waiting).toContain('DKIM');
		expect(step({ spfOk: false }).waiting).toContain('SPF');
		expect(step({ stage: 3, published: [suggestedDmarc('acme.test', 3)] })).toEqual({ advance: false, waiting: null });
	});
});
