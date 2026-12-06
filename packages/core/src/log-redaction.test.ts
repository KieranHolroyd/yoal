import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
	createRedactor,
	createSecretFingerprints,
	redactionRuleError,
} from './log-redaction.ts';

const redactor = createRedactor();
const R = (kind: string) => `[REDACTED:${kind}]`;

/** A Yoal-style random token: `randomToken(32)` is 43 base64url characters. */
const token43 = () => randomBytes(32).toString('base64url');
/** A fixed 43-character base64url value with both cases and digits (deterministic tests). */
const FIXED_TOKEN = 'q8ZfK2mNvX4rT7wLpB9cJ1sHdG6yA3eU5oRiW0kVnQx';

function expectRedacted(input: string, kind: string, mustNotContain: string) {
	const result = redactor.redact(input);
	expect(result.text).not.toContain(mustNotContain);
	expect(result.text).toContain(R(kind));
	expect(result.hits).toContain(kind as never);
	return result;
}


describe('built-in detectors (LOGS.md §10.4)', () => {
	test('Authorization header keeps the scheme', () => {
		const r = expectRedacted(`> Authorization: Bearer ${FIXED_TOKEN}`, 'authorization', FIXED_TOKEN);
		expect(r.text).toBe(`> Authorization: Bearer ${R('authorization')}`);
		expect(redactor.redact('authorization=Basic dXNlcjpwYXNzd29yZA==').text).toBe(`authorization=Basic ${R('authorization')}`);
		expect(redactor.redact('{"authorization":"Token abcdefgh12345678"}').text).toBe(`{"authorization":"Token ${R('authorization')}"}`);
		expect(redactor.redact(`Proxy-Authorization: ${FIXED_TOKEN}`).text).toBe(`Proxy-Authorization: ${R('authorization')}`);
	});

	test('private key blocks, including unterminated ones', () => {
		const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA1\nabcdef\n-----END RSA PRIVATE KEY-----';
		expect(redactor.redact(`key:\n${pem}\ndone`).text).toBe(`key:\n${R('private_key')}\ndone`);
		expect(redactor.redact('-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA').text).toBe(R('private_key'));
		expect(redactor.redact('-----BEGIN PUBLIC KEY-----\nMFkwEwYHKoZIzj0CAQYIKoZI\n-----END PUBLIC KEY-----').hits).toEqual([]);
	});

	test('credential-named keys, in every common shape', () => {
		expect(redactor.redact('login failed password=hunter2 user=bob').text).toBe(`login failed password=${R('credential')} user=bob`);
		expect(redactor.redact('{"password":"correct horse battery","user":"bob"}').text).toBe(`{"password":"${R('credential')}","user":"bob"}`);
		expect(redactor.redact("DB_PASSWORD='x y z'").text).toBe(`DB_PASSWORD='${R('credential')}'`);
		expect(redactor.redact('client_secret: abcdefgh12345678').text).toBe(`client_secret: ${R('credential')}`);
		expect(redactor.redact('config apiKey="sk-proj-abcdefgh1234"').text).toBe(`config apiKey="${R('credential')}"`);
		expect(redactor.redact('GET /cb?code=x&access_token=abcdefgh12345678&state=1').text).toBe(
			`GET /cb?code=x&access_token=${R('credential')}&state=1`,
		);
		expect(redactor.redact('secret=topsecretvalue').text).toBe(`secret=${R('credential')}`);
	});
});

describe("Yoal's own credentials", () => {
	test('API keys and CLI tokens (yoal_ + randomToken(32))', () => {
		for (let i = 0; i < 50; i++) {
			const key = `yoal_${token43()}`;
			const r = redactor.redact(`yoal deploy --token ${key} ok`);
			expect(r.text).toBe(`yoal deploy --token ${R('yoal_api_key')} ok`);
		}
	});
});

describe('known secret values (S5)', () => {
	test('raw, base64 and URL-encoded forms, anywhere in a line', () => {
		const secret = 'pa$$w0rd/With+Symbols&=';
		const r = createRedactor({ secrets: [secret] });
		expect(r.redact(`x ${secret} y`).text).toBe(`x ${R('known_secret')} y`);
		expect(r.redact(secret).text).toBe(R('known_secret'));
		expect(r.redact(`${secret}${secret}`).text).toBe(R('known_secret') + R('known_secret'));
		const b64 = Buffer.from(secret).toString('base64');
		expect(r.redact(`blob:${b64}`).text).toBe(`blob:${R('known_secret')}`);
		expect(r.redact(`q=${encodeURIComponent(secret)}&x=1`).text).toBe(`q=${R('known_secret')}&x=1`);
		expect(r.redact(`x ${secret} y`).hits).toEqual(['known_secret']);
	});

	test('fingerprints work without the plaintext, and need the same key', () => {
		const key = randomBytes(32);
		const fingerprints = createSecretFingerprints(['db-password-123456'], key);
		expect(JSON.stringify(fingerprints)).not.toContain('db-password');
		// Round-trips through JSON (it is stored).
		const restored = JSON.parse(JSON.stringify(fingerprints));
		const r = createRedactor({ fingerprints: restored, fingerprintKey: key });
		expect(r.redact('pw db-password-123456').text).toBe(`pw ${R('known_secret')}`);
		const wrongKey = createRedactor({ fingerprints: restored, fingerprintKey: randomBytes(32) });
		expect(wrongKey.redact('pw db-password-123456').text).toBe('pw db-password-123456');
		expect(() => createRedactor({ fingerprints })).toThrow();
	});
});

describe('org regex rules', () => {
	test('rules must be in the safe regex subset shared with the query parser', () => {
		for (const pattern of ['(a|a)*$', '(a|aa)*c', 'a*a*a*a*c', '.*x.*y', '\\w+\\w+c', 'a(?=b)', '(a)\\1']) {
			expect(redactionRuleError({ name: 'x', pattern })).not.toBeNull();
		}
		expect(redactionRuleError({ name: 'x', pattern: 'a*a*c', flags: 'i' })).toContain('backtrack');
		for (const pattern of ['acct_[0-9]{8}', 'sess-[a-f0-9]{32}', 'token=\\w+', '"secret":"[^"]*"']) {
			expect(redactionRuleError({ name: 'x', pattern })).toBeNull();
		}
	});
});

describe('adversarial lines (timing guard)', () => {
	test('every detector stays linear-ish on 16 KiB lines built against it', () => {
		const r = createRedactor({ rules: [{ name: 'acct', pattern: 'acct_[0-9]{8}' }] });
		// Absolute budgets flake on loaded CI runners, so check the growth instead: quadrupling the line
		// must not much more than quadruple the time (a quadratic pattern would be ~16x). The generous
		// absolute cap still catches anything catastrophic.
		const fill = (size: number, unit: string, tail = '') =>
			unit.repeat(Math.ceil(size / unit.length)).slice(0, size - tail.length) + tail;
		const shapes: Array<(size: number) => string> = [
			(n) => fill(n, 'a.', 'token'),
			(n) => fill(n, 'a_', 'token'),
			(n) => fill(n, 'a-', 'password'),
			(n) => fill(n, 'api-key'),
			(n) => fill(n, 'token='),
			(n) => fill(n, 'secret'),
			(n) => fill(n, 'authorization: '),
			(n) => fill(n, 'cookie=a; '),
			(n) => fill(n, 'bearer '),
			(n) => fill(n, 'k=' + 'A1b2'.repeat(10) + ' '),
			(n) => `a=${'A1b2'.repeat((n - 8) / 4)}A1b===`,
			(n) => fill(n, 'yoal_'),
			(n) => fill(n, 'eyJaaaaaaaaa.'),
			(n) => fill(n, 'a://b:c'),
			(n) => fill(n, 'pass:"\\'),
			(n) => fill(n, 'acct_1234567'),
		];
		const time = (line: string) => {
			const started = performance.now();
			r.redact(line);
			return performance.now() - started;
		};
		// Interleave short and long runs and keep the fastest of each, so a GC pause or a noisy
		// neighbour on a shared runner lands on both sides instead of skewing the ratio.
		const bestPair = (short: string, long: string) => {
			let tShort = Infinity;
			let tLong = Infinity;
			for (let run = 0; run < 5; run++) {
				tShort = Math.min(tShort, time(short));
				tLong = Math.min(tLong, time(long));
			}
			return { tShort, tLong };
		};
		const small = 16 * 1024;
		const large = 4 * small;
		for (const shape of shapes) {
			const short = shape(small);
			const long = shape(large);
			expect([short.length, long.length]).toEqual([small, large]);
			const { tShort, tLong } = bestPair(short, long);
			const label = short.slice(0, 24);
			expect({ label, tooSlow: tShort > 100 }).toEqual({ label, tooSlow: false });
			// Linear is ~4x and quadratic ~16x; 10x leaves room for runner noise and still catches
			// quadratic. Floor the baseline so sub-millisecond noise cannot fake a big ratio.
			const ratio = tLong / Math.max(tShort, 0.5);
			expect({ label, superlinear: ratio > 10, ratio: ratio > 10 ? ratio : 0 }).toEqual({ label, superlinear: false, ratio: 0 });
		}
	});
});
