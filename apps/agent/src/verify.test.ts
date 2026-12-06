import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { desiredStateSchema, type DesiredState } from '@yoal/contracts';
import {
	handleSiteRequest,
	signVisitorCookie,
	UsedTokenCache,
} from './verify.ts';

const NOW = 1_800_000_000;
const SITE_KEY = 'site-key-0123456789';
const HOST = 'secret.example.com';
const LOGIN = 'https://cloud.example.com/_yoal/site-login?project=prj_1';

function state(): DesiredState {
	return desiredStateSchema.parse({
		version: 7,
		nodeId: 'nod_1',
		agentVersion: '0.1.0',
		generatedAt: new Date(NOW * 1000).toISOString(),
		contentDomain: 'example.com',
		releases: [{ sha256: 'a'.repeat(64), url: null, sizeBytes: 10, fileCount: 1, precompressed: true }],
		routes: [
			{
				projectId: 'prj_1',
				slug: 'secret',
				host: HOST,
				deploymentId: 'dep_1',
				release: 'a'.repeat(64),
				access: { mode: 'password', siteKey: SITE_KEY, loginUrl: LOGIN },
				accessMode: 'password',
				spa: false,
				cleanUrls: false,
				trailingSlash: 'ignore',
				notFound: null,
				redirects: [],
				headers: [],
			},
		],
		revocations: [],
		hostRedirects: [],
	});
}

function verifyRequest(headers: Record<string, string>): Request {
	return new Request('http://agent.local/_yoal/verify', { headers });
}

/** Callback token as the control plane mints it: 60 s `exp`, session `sexp`, one-time `jti`. */
function token(claims: Record<string, unknown>, key = SITE_KEY): string {
	const full = {
		jti: crypto.randomUUID(),
		sexp: typeof claims.exp === 'number' ? claims.exp + 3600 : NOW + 3600,
		...claims,
	};
	const payload = Buffer.from(JSON.stringify(full)).toString('base64url');
	const signature = createHmac('sha256', key).update(payload).digest('base64url');
	return `${payload}.${signature}`;
}

const options = {
	state: state(),
	cookieName: '__yoal_s',
	insecureHttp: false,
	nowSeconds: () => NOW,
};

describe('visitor cookies', () => {
	test('accepts a valid host-only cookie', () => {
		const exp = NOW + 3600;
		const cookie = `${exp}.${signVisitorCookie(SITE_KEY, HOST, exp)}`;
		const response = handleSiteRequest(
			verifyRequest({
				'x-forwarded-host': HOST,
				'x-forwarded-uri': '/page?x=1',
				cookie: `other=1; __yoal_s=${cookie}; another=2`,
			}),
			options,
		);
		expect(response.status).toBe(200);
		expect(response.headers.get('x-yoal-visitor')).toBe(String(exp));
		expect(response.headers.get('x-yoal-project')).toBe('prj_1');
	});

	test('rejects a forged signature and redirects with an encoded return URL', () => {
		const exp = NOW + 3600;
		const response = handleSiteRequest(
			verifyRequest({
				'x-forwarded-host': HOST,
				'x-forwarded-uri': '/page?x=1',
				cookie: `__yoal_s=${exp}.forged`,
			}),
			options,
		);
		expect(response.status).toBe(302);
		const location = response.headers.get('location');
		expect(location).not.toBeNull();
		const url = new URL(location!);
		expect(url.origin + url.pathname).toBe('https://cloud.example.com/_yoal/site-login');
		expect(url.searchParams.get('project')).toBe('prj_1');
		expect(url.searchParams.get('return')).toBe('https://secret.example.com/page?x=1');
	});

	test('rejects a cookie minted for another host', () => {
		const exp = NOW + 3600;
		const response = handleSiteRequest(
			verifyRequest({
				'x-forwarded-host': HOST,
				cookie: `__yoal_s=${exp}.${signVisitorCookie(SITE_KEY, 'other.example.com', exp)}`,
			}),
			options,
		);
		expect(response.status).toBe(302);
	});

	test('rejects a cookie for a revoked share session', () => {
		const exp = NOW + 3600;
		const cookie = `${exp}.red_1.${signVisitorCookie(SITE_KEY, HOST, exp, 'red_1')}`;
		const withRevocation = state();
		withRevocation.revocations = [
			{ id: 'red_1', kind: 'session', revokedAt: new Date(NOW * 1000).toISOString() },
		];
		const response = handleSiteRequest(
			verifyRequest({
				'x-forwarded-host': HOST,
				'x-forwarded-uri': '/',
				cookie: `__yoal_s=${cookie}`,
			}),
			{ ...options, state: withRevocation },
		);
		expect(response.status).toBe(302);
		expect(response.headers.get('location')).toContain('/_yoal/site-login');
	});
});

describe('login callback', () => {
	test('redeems a callback token only once', () => {
		const usedTokens = new UsedTokenCache();
		const signed = token({ host: HOST, exp: NOW + 60, sub: 'usr_1', kind: 'platform' });
		const request = () =>
			new Request(`http://agent.local/_yoal/callback?token=${signed}`, {
				headers: { 'x-forwarded-host': HOST },
			});
		expect(handleSiteRequest(request(), { ...options, usedTokens }).status).toBe(302);
		const replay = handleSiteRequest(request(), { ...options, usedTokens });
		expect(replay.status).toBe(403);
		expect(replay.headers.get('set-cookie')).toBeNull();
		// Once the token itself has expired its id is forgotten; the expiry check still refuses it.
		const later = handleSiteRequest(request(), { ...options, usedTokens, nowSeconds: () => NOW + 61 });
		expect(later.status).toBe(403);
		// Expired ids are pruned on the next claim, so memory stays bounded by the token lifetime.
		expect(usedTokens.claim('next-token', NOW + 120, NOW + 61)).toBe(true);
		expect(usedTokens.size).toBe(1);
	});

	test('rejects long-lived tokens and tokens without a one-time id', () => {
		const longLived = token({ host: HOST, exp: NOW + 3600, sub: 'usr_1', kind: 'platform' });
		const response = handleSiteRequest(
			new Request(`http://agent.local/_yoal/callback?token=${longLived}`, {
				headers: { 'x-forwarded-host': HOST },
			}),
			options,
		);
		expect(response.status).toBe(403);

		const payload = Buffer.from(
			JSON.stringify({ host: HOST, exp: NOW + 60, sub: 'usr_1', kind: 'platform' }),
		).toString('base64url');
		const legacy = `${payload}.${createHmac('sha256', SITE_KEY).update(payload).digest('base64url')}`;
		const legacyResponse = handleSiteRequest(
			new Request(`http://agent.local/_yoal/callback?token=${legacy}`, {
				headers: { 'x-forwarded-host': HOST },
			}),
			options,
		);
		expect(legacyResponse.status).toBe(400);
	});
});

describe('sign out everyone (rotated site key)', () => {
	// The control plane rotates a project's site key by bumping its session epoch; the agent only
	// sees a new `siteKey` on the route, so everything signed with the old key must stop verifying.
	const ROTATED_KEY = 'site-key-rotated-epoch-1';
	function rotated(): DesiredState {
		const next = state();
		next.routes[0]!.access.siteKey = ROTATED_KEY;
		return next;
	}
	const cookieFor = (key: string, sid?: string) => {
		const exp = NOW + 3600;
		return sid
			? `${exp}.${sid}.${signVisitorCookie(key, HOST, exp, sid)}`
			: `${exp}.${signVisitorCookie(key, HOST, exp)}`;
	};
	const verify = (cookie: string, routeState: DesiredState) =>
		handleSiteRequest(
			verifyRequest({ 'x-forwarded-host': HOST, 'x-forwarded-uri': '/', cookie: `__yoal_s=${cookie}` }),
			{ ...options, state: routeState },
		);

	test('password, platform and share cookies from before the rotation are refused', () => {
		expect(verify(cookieFor(SITE_KEY), state()).status).toBe(200);
		expect(verify(cookieFor(SITE_KEY), rotated()).status).toBe(302);
		expect(verify(cookieFor(SITE_KEY, 'red_9'), rotated()).status).toBe(302);
	});
});
