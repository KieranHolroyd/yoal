import { describe, expect, test } from 'bun:test';
import { emailInboundDetails, emailInboxTable, emailRouteTable, printable, type EmailInboundDetailView } from './email.ts';

const message: EmailInboundDetailView = {
	id: 'ei_1', recipient: 'sales@example.com', from: 'a@sender.test', fromName: 'Ann\u001b[2J', subject: 'Hi\u001b]0;owned\u0007\nthere',
	snippet: '', sizeBytes: 10, attachments: 1, spf: 'pass', dkim: 'pass', dmarc: 'fail', spam: true, spamScore: 8.1, spamReasons: ['On a blocklist\u001b[2J'], read: false, stored: true,
	forwardedTo: [], receivedAt: '2026-12-31T10:00:00.000Z', expiresAt: '2027-01-30T10:00:00.000Z', envelopeFrom: 'a@sender.test',
	to: ['sales@example.com'], cc: [], replyTo: [], date: null, text: 'one\r\n\ttwo\u001b[31m\u009b1m\u202Eevil', html: null,
	attachmentList: [{ index: 0, filename: 'x\u001b[1m.pdf', contentType: 'application/pdf', sizeBytes: 2048 }],
};

describe('received mail in a terminal', () => {
	test('a sender cannot send escape sequences to it', () => {
		const shown = emailInboundDetails(message) + emailInboxTable([message]);
		// eslint-disable-next-line no-control-regex -- the point of the test
		expect(shown).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e]/);
		expect(shown).toContain('one\n\ttwo[31m1mevil');
	});

	test('a subject stays on one line; a body keeps its lines', () => {
		expect(printable('a\r\nb\tc')).toBe('a b c');
		expect(printable('a\r\nb\tc', true)).toBe('a\nb\tc');
	});

	test('suspicious mail and forward-only mail say so', () => {
		expect(emailInboundDetails(message)).toMatch(/Spam score +8\.1\n[^]*looks like spam or a fake sender\.\n {2}- On a blocklist/);
		expect(emailInboundDetails({ ...message, spamScore: undefined, spamReasons: undefined })).toContain('looks like spam');
		expect(emailInboundDetails({ ...message, stored: false })).toContain('only forwards');
	});
});

test('the address table shows where mail goes and what still waits', () => {
	const table = emailRouteTable([
		{ id: 'er_1', address: 'sales@example.com', domain: 'example.com', catchAll: false, enabled: true, keep: true, forwardTo: [{ address: 'me@gmail.test', status: 'pending' }], description: '', receiving: false, lastReceivedAt: null, createdAt: '', updatedAt: '' },
	]);
	expect(table).toContain('me@gmail.test (pending)');
	expect(table).toContain('domain not receiving');
});
