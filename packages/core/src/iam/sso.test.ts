import { describe, expect, test } from 'bun:test';
import {
	isAllowedSsoUrl,
	ssoSamlSpMetadataXml,
	verifiedDomainForEmail
} from './sso.ts';

describe('verifiedDomainForEmail', () => {
	const domains = [
		{ domain: 'example.com', verifiedAt: null },
		{ domain: 'mail.example.com', verifiedAt: 1 }
	];

	test('only a verified row routes', () => {
		expect(verifiedDomainForEmail('ada@example.com', domains)).toBeNull();
		expect(verifiedDomainForEmail('ada@mail.example.com', domains)).toEqual(domains[1]!);
	});

	test('matching is exact, never a suffix', () => {
		expect(verifiedDomainForEmail('ada@sub.mail.example.com', domains)).toBeNull();
		expect(verifiedDomainForEmail('ada@evil-example.com', domains)).toBeNull();
	});
});

// ---------------------------------------------------------------- SAML providers (I19, §8.3)

describe('isAllowedSsoUrl', () => {
	test('allows https and loopback http only', () => {
		expect(isAllowedSsoUrl('https://idp.example.com/sso')).toBe(true);
		expect(isAllowedSsoUrl('http://localhost:8080/sso')).toBe(true);
		expect(isAllowedSsoUrl('http://127.0.0.1/sso')).toBe(true);
		expect(isAllowedSsoUrl('http://idp.example.com/sso')).toBe(false);
		expect(isAllowedSsoUrl('urn:example:idp')).toBe(false);
		expect(isAllowedSsoUrl('not a url')).toBe(false);
	});
});

describe('SAML service-provider metadata', () => {
	const certificateA = `-----BEGIN CERTIFICATE-----\n${'A'.repeat(120)}\n-----END CERTIFICATE-----`;

	test('escapes attribute values and omits an unconfigured SLO endpoint', () => {
		const xml = ssoSamlSpMetadataXml({
			entityId: 'https://yoal.example/sp?a=1&b="2"',
			acsUrl: 'https://yoal.example/acs',
			certificates: [certificateA],
			wantAssertionsSigned: false,
			identifierFormat: 'urn:example:nameid'
		});
		expect(xml).toContain('entityID="https://yoal.example/sp?a=1&amp;b=&quot;2&quot;"');
		expect(xml).toContain('WantAssertionsSigned="false"');
		expect(xml).toContain('<md:NameIDFormat>urn:example:nameid</md:NameIDFormat>');
		expect(xml).not.toContain('SingleLogoutService');
	});
});
