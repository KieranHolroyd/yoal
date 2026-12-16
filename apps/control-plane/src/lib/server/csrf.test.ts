import { describe, expect, test } from 'bun:test';
import { checkCsrf } from './csrf.ts';

const ORIGIN = 'https://cloud.example.com';
const req = (method: string, path: string, headers: Record<string, string> = {}) => {
	const url = new URL(path, ORIGIN);
	return [new Request(url, { method, headers }), url] as const;
};

describe('checkCsrf', () => {
	test('cross-origin mutation is blocked', () => {
		expect(checkCsrf(...req('POST', '/api/auth/oauth2/consent', { origin: 'https://evil.example' }), ORIGIN).ok).toBe(false);
	});

	test('deployed content on a sibling subdomain is cross-origin', () => {
		expect(checkCsrf(...req('POST', '/projects/x/delete', { origin: 'https://evil.example.com' }), ORIGIN).ok).toBe(false);
	});

	test('missing Origin without same-origin fetch metadata is blocked', () => {
		expect(checkCsrf(...req('POST', '/api/auth/sign-out'), ORIGIN).ok).toBe(false);
		expect(checkCsrf(...req('POST', '/api/auth/sign-out', { 'sec-fetch-site': 'cross-site' }), ORIGIN).ok).toBe(false);
		expect(checkCsrf(...req('POST', '/api/auth/sign-out', { 'sec-fetch-site': 'same-origin' }), ORIGIN).ok).toBe(true);
	});

	test('cookieless OAuth/MCP endpoints accept cross-origin calls', () => {
		for (const path of ['/api/auth/oauth2/token', '/api/auth/oauth2/register', '/mcp'])
			expect(checkCsrf(...req('POST', path, { origin: 'https://claude.ai' }), ORIGIN).ok).toBe(true);
	});

	test('edge service-token touch accepts the agent POST with no Origin', () => {
		expect(checkCsrf(...req('POST', '/api/v1/access/service-tokens/touch'), ORIGIN).ok).toBe(true);
	});

	test('STS token exchange accepts non-browser callers without Origin', () => {
		expect(checkCsrf(...req('POST', '/api/iam/token'), ORIGIN).ok).toBe(true);
	});

	test('allowlist is exact, not a prefix', () => {
		expect(checkCsrf(...req('POST', '/api/auth/oauth2/token-evil'), ORIGIN).ok).toBe(false);
		expect(checkCsrf(...req('POST', '/mcp/admin'), ORIGIN).ok).toBe(false);
	});

	test('SAML ACS, callback and IdP-initiated SLO accept cross-site IdP POSTs', () => {
		const idp = { origin: 'https://idp.example.okta.com' };
		expect(checkCsrf(...req('POST', '/api/auth/sso/saml2/sp/acs/prov-1', idp), ORIGIN).ok).toBe(true);
		expect(checkCsrf(...req('POST', '/api/auth/sso/saml2/callback/prov-1', { origin: 'null' }), ORIGIN).ok).toBe(true);
		expect(checkCsrf(...req('POST', '/api/auth/sso/saml2/sp/slo/prov-1', idp), ORIGIN).ok).toBe(true);
	});

	test('SAML exemption does not cover the session-authenticated SP-initiated logout or siblings', () => {
		expect(checkCsrf(...req('POST', '/api/auth/sso/saml2/logout/prov-1', { origin: 'https://evil.example' }), ORIGIN).ok).toBe(false);
		expect(checkCsrf(...req('POST', '/api/auth/sso/saml2/spx/acs/prov-1', { origin: 'https://evil.example' }), ORIGIN).ok).toBe(false);
	});

	test('kubernetes log shipper POSTs carry only a bearer token, so they pass without Origin', () => {
		const headers = { authorization: 'Bearer ingest-token', 'content-type': 'application/x-ndjson' };
		expect(checkCsrf(...req('POST', '/api/v1/kubernetes-ingest/cluster-1', headers), ORIGIN).ok).toBe(true);
		expect(checkCsrf(...req('POST', '/api/v1/kubernetes-ingestx/cluster-1', headers), ORIGIN).ok).toBe(false);
	});

	test('cookieless prefixes cover only their own subtree', () => {
		expect(checkCsrf(...req('POST', '/api/agent/heartbeat', { origin: 'https://evil.example' }), ORIGIN).ok).toBe(true);
		expect(checkCsrf(...req('POST', '/ingest/api/1/envelope/', { origin: 'https://shop.example' }), ORIGIN).ok).toBe(true);
		for (const path of ['/api/agentx', '/api/v1/site-access', '/api/v1/site-access-evil', '/ingestx/api/1/envelope/'])
			expect(checkCsrf(...req('POST', path, { origin: 'https://evil.example' }), ORIGIN).ok).toBe(false);
	});
});
