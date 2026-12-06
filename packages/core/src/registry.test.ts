import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { X509Certificate, verify } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { DEFAULT_FEATURES } from '@yoal/contracts';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { serviceAccountPrincipalFromYoalToken, verifyYoalToken } from './iam/token-consumers.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const DIGEST = `sha256:${'c'.repeat(64)}`;
const HOST = 'registry.sites.test';

/** A fake zot: manifests answer with DIGEST when the bearer token grants pull on the repository. */
const zotCalls: Array<{ url: string; method: string; authorization: string | null }> = [];
let lastCert = '';
function claims(authorization: string | null): { access?: Array<{ name: string; actions: string[] }> } | null {
	if (!authorization?.startsWith('Bearer ')) return null;
	const [h, p, s] = authorization.slice(7).split('.');
	const cert = new X509Certificate(lastCert);
	if (!verify('sha256', Buffer.from(`${h}.${p}`), { key: cert.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s!, 'base64url')))
		return null;
	return JSON.parse(Buffer.from(p!, 'base64url').toString());
}
const registryFetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
	const url = String(input instanceof Request ? input.url : input);
	const authorization = new Headers(init.headers).get('authorization');
	zotCalls.push({ url, method: init.method ?? 'GET', authorization });
	const match = /^https:\/\/registry\.sites\.test\/v2\/(.+)\/(manifests|tags)\/(.+)$/.exec(url);
	if (!match) return new Response(null, { status: 404 });
	const granted = claims(authorization)?.access?.find((entry) => entry.name === match[1]);
	if (!granted) return new Response(null, { status: 401 });
	if (match[2] === 'tags') return Response.json({ name: match[1], tags: ['2', '1', 'yoal-d-dep_x'] });
	if ((init.method ?? 'GET') === 'DELETE') return granted.actions.includes('delete') ? new Response(null, { status: 202 }) : new Response(null, { status: 401 });
	return new Response(null, { status: 200, headers: { 'Docker-Content-Digest': DIGEST } });
}) as typeof fetch;

const dir = mkdtempSync(join(tmpdir(), 'yoal-registry-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		platformStore: {
			kind: 'r2',
			s3: {
				endpoint: 'https://r2.example.com',
				bucket: 'platform',
				region: 'auto',
				accessKeyId: 'PLATFORM_KEY',
				secretAccessKey: 'platform-secret-123',
				pathStyle: true,
			},
		},
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		features: DEFAULT_FEATURES,
		registryFetch,
	},
});

const admin = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_a', role: 'owner', platformAdmin: true });
const adminKey = buildPrincipal({ kind: 'apiKey', userId: 'user_1', orgId: 'org_a', role: 'owner', platformAdmin: true, granted: ['image:push'] });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_a', role: 'viewer' });
const deployer = buildPrincipal({ kind: 'user', userId: 'user_3', orgId: 'org_a', role: 'deployer' });
const outsider = buildPrincipal({ kind: 'user', userId: 'user_9', orgId: 'org_b', role: 'owner' });
let workerId = '';

function decode(token: string) {
	return JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()) as {
		aud: string;
		sub: string;
		exp: number;
		iat: number;
		access: Array<{ type: string; name: string; actions: string[] }>;
	};
}

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeAll(async () => {
	opened.sqlite.run('CREATE TABLE IF NOT EXISTS organization (id TEXT PRIMARY KEY, name TEXT, slug TEXT, createdAt TEXT)');
	opened.sqlite.run(`INSERT INTO organization (id, name, slug) VALUES ('org_a', 'Acme', 'acme'), ('org_b', 'Other', 'other'), ('org_scope', 'Scoped', 'scope')`);
	core.nodes.join({ token: core.nodes.createJoinToken(admin, 'edge').token, name: 'edge' });
	workerId = core.nodes.join({ token: core.nodes.createJoinToken(admin, 'worker').token, name: 'homelab' }).nodeId;
	await core.projects.create(admin, {
		name: 'shop',
		slug: 'shop',
		runtime: 'container',
		placement: 'auto',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	// Real principals carry member rows; the engine's legacy fallback stops once a write bumps
	// iamVersion, so seed the base bindings these fixtures stand for.
	for (const [principal, role] of [
		[admin, 'owner'],
		[viewer, 'viewer'],
		[deployer, 'deployer'],
		[outsider, 'owner'],
	] as const) {
		await core.ctx.iam.bind(admin, {
			principalType: 'user',
			principalId: principal.userId,
			roleId: role,
			scope: { type: 'org' },
		});
	}
});

describe('registry settings', () => {
	test('is off until a platform admin enables it on a node, from the dashboard only', () => {
		expect(core.registry.view(viewer)).toMatchObject({ enabled: false, host: HOST, status: 'disabled', engine: 'zot' });
		expect(() => core.registry.update(adminKey, { enabled: true, node: 'homelab' })).toThrow(/signed in to the dashboard/);
		expect(() => core.registry.update(deployer, { enabled: true, node: 'homelab' })).toThrow(/platform admin/i);
		expect(() => core.registry.update(admin, { enabled: true })).toThrow(/Choose the node/);
		const view = core.registry.update(admin, { enabled: true, node: 'homelab', keepTags: 12 });
		expect(view).toMatchObject({ enabled: true, node: { id: workerId, name: 'homelab' }, keepTags: 12, status: 'pending' });
		expect(view.realm).toBe('https://control.test/api/registry/token');
	});
});

describe('token realm', () => {
	test('grants a member only their own org namespace and only what their role allows', () => {
		const pushed = core.registry.issueToken({ kind: 'principal', principal: deployer }, HOST, [
			'repository:acme/shop:push,pull',
			'repository:other/x:pull',
			'repository:acme/shop:delete',
		]);
		const token = decode(pushed.token);
		expect(token.aud).toBe(HOST);
		expect(token.exp - token.iat).toBe(300);
		expect(token.access).toEqual([
			{ type: 'repository', name: 'acme/shop', actions: ['push', 'pull'] },
		]);
		expect(decode(core.registry.issueToken({ kind: 'principal', principal: viewer }, HOST, ['repository:acme/shop:push,pull']).token).access).toEqual([
			{ type: 'repository', name: 'acme/shop', actions: ['pull'] },
		]);
		expect(decode(core.registry.issueToken({ kind: 'principal', principal: outsider }, HOST, ['repository:acme/shop:pull']).token).access).toEqual([]);
		// Docker's login probe: no scope, still a token.
		expect(decode(core.registry.issueToken({ kind: 'principal', principal: viewer }, null, []).token).access).toEqual([]);
	});

	test('accepts a workload or STS token for its own org, narrowed by the token scope and resources', async () => {
		opened.sqlite.run(
			`INSERT INTO service_accounts
			   (id, org_id, name, description, owner_group_id, disabled_at, created_by, created_at)
			 VALUES ('sa_registry', 'org_a', 'registry-ci', '', NULL, NULL, 'system:test', ?)`,
			[Date.now()],
		);
		core.ctx.iam.bind(admin, {
			principalType: 'serviceAccount',
			principalId: 'sa_registry',
			roleId: 'deployer',
			scope: { type: 'org' },
		});

		const workloadToken = await core.ctx.signingKeys.sign(
			'workload',
			{
				sub: 'sa_registry',
				aud: 'yoal',
				org_id: 'org_a',
				project_id: 'prj_x',
				environment: 'production',
			},
			3600,
		);
		const workloadIdentity = await verifyYoalToken(core.ctx, workloadToken);
		expect(workloadIdentity).not.toBeNull();
		const workloadPrincipal = serviceAccountPrincipalFromYoalToken(core.ctx, workloadIdentity!);
		expect(
			decode(
				core.registry.issueToken({ kind: 'principal', principal: workloadPrincipal }, HOST, [
					'repository:acme/shop:push,pull',
					// Another org's namespace is never granted, even with a valid token.
					'repository:other/x:pull',
				]).token,
			).access,
		).toEqual([{ type: 'repository', name: 'acme/shop', actions: ['push', 'pull'] }]);

		// An STS token's scope can only narrow the account: pull at acme/shop, nothing elsewhere.
		const stsToken = await core.ctx.signingKeys.sign(
			'sts',
			{
				sub: 'sa_registry',
				aud: 'yoal',
				org_id: 'org_a',
				trust_id: 'ft_registry',
				scope: 'image:pull',
				resources: ['repository:acme/shop'],
			},
			900,
		);
		const stsIdentity = await verifyYoalToken(core.ctx, stsToken);
		expect(stsIdentity).not.toBeNull();
		const stsPrincipal = serviceAccountPrincipalFromYoalToken(core.ctx, stsIdentity!);
		expect(
			decode(
				core.registry.issueToken({ kind: 'principal', principal: stsPrincipal }, HOST, [
					'repository:acme/shop:pull,push',
					'repository:acme/other:pull',
				]).token,
			).access,
		).toEqual([{ type: 'repository', name: 'acme/shop', actions: ['pull'] }]);

		// A resource ceiling for another repository grants nothing for this one.
		const elsewhereToken = await core.ctx.signingKeys.sign(
			'sts',
			{
				sub: 'sa_registry',
				aud: 'yoal',
				org_id: 'org_a',
				trust_id: 'ft_registry',
				scope: 'image:pull',
				resources: ['repository:acme/other'],
			},
			900,
		);
		const elsewherePrincipal = serviceAccountPrincipalFromYoalToken(
			core.ctx,
			(await verifyYoalToken(core.ctx, elsewhereToken))!,
		);
		expect(
			decode(
				core.registry.issueToken({ kind: 'principal', principal: elsewherePrincipal }, HOST, [
					'repository:acme/shop:pull',
				]).token,
			).access,
		).toEqual([]);

		opened.sqlite.run("DELETE FROM iam_bindings WHERE principal_id = 'sa_registry'");
		opened.sqlite.run("DELETE FROM service_accounts WHERE id = 'sa_registry'");
	});
});

describe('GitHub Actions OIDC (G3)', () => {
	const { generateKeyPairSync, sign } = require('node:crypto') as typeof import('node:crypto');
	const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'gh-1', alg: 'RS256', use: 'sig' };
	const jwks = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = String(input instanceof Request ? input.url : input);
		if (url === 'https://token.actions.githubusercontent.com/.well-known/jwks') return Response.json({ keys: [jwk] });
		return registryFetch(input, init);
	}) as typeof fetch;
	function oidcToken(claims: Record<string, unknown>, kid = 'gh-1'): string {
		const now = Math.floor(Date.now() / 1000);
		const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
		const payload = Buffer.from(
			JSON.stringify({
				iss: 'https://token.actions.githubusercontent.com',
				aud: HOST,
				sub: 'repo:acme-gh/web:ref:refs/heads/main',
				repository: 'acme-gh/web',
				ref: 'refs/heads/main',
				iat: now,
				exp: now + 300,
				...claims,
			}),
		).toString('base64url');
		return `${header}.${payload}.${sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), privateKey).toString('base64url')}`;
	}
	const login = (token: string) => ({ kind: 'login' as const, username: 'github-oidc', password: token });

	test('a trust lets one GitHub repository push to one registry repository, with no secret', async () => {
		(core.ctx.config as { registryFetch?: typeof fetch }).registryFetch = jwks;
		require('./registry-oidc.ts').resetOidcKeyCache();
		expect(() => core.registry.createOidcTrust(viewer, { githubRepository: 'acme-gh/web', repository: 'acme/web' })).toThrow(/image:credentials/);
		expect(() => core.registry.createOidcTrust(admin, { githubRepository: 'acme-gh/web', repository: 'other/web' })).toThrow(/your namespace/);
		const trust = core.registry.createOidcTrust(admin, { githubRepository: 'acme-gh/web', ref: 'refs/heads/main', repository: 'acme/web' });
		const issued = await core.registry.authorize(login(oidcToken({})), HOST, ['repository:acme/web:push,pull', 'repository:acme/other:pull']);
		expect(decode(issued.token).access).toEqual([{ type: 'repository', name: 'acme/web', actions: ['push', 'pull'] }]);
		expect(decode(issued.token).sub).toBe('github:repo:acme-gh/web:ref:refs/heads/main');
		expect(core.registry.listRepositories(viewer).map((repo) => repo.name)).toContain('acme/web');
		core.registry.deleteOidcTrust(admin, trust.id);
		await expect(core.registry.authorize(login(oidcToken({})), HOST, ['repository:acme/web:pull'])).rejects.toThrow(/No organisation trusts/);
	});

	test('refuses another ref, audience, issuer, expired tokens, unknown keys and bad signatures', async () => {
		core.registry.createOidcTrust(admin, { githubRepository: 'acme-gh/web', ref: 'refs/tags/*', repository: 'acme/*', push: false });
		const pull = await core.registry.authorize(login(oidcToken({ ref: 'refs/tags/v1' })), HOST, ['repository:acme/web:push,pull']);
		expect(decode(pull.token).access).toEqual([{ type: 'repository', name: 'acme/web', actions: ['pull'] }]);
		const refuse = (claims: Record<string, unknown>, kid?: string) =>
			core.registry.authorize(login(oidcToken(claims, kid)), HOST, ['repository:acme/web:pull']);
		await expect(refuse({ ref: 'refs/heads/feature' })).rejects.toThrow(/No organisation trusts/);
		await expect(refuse({ aud: 'sts.amazonaws.com' })).rejects.toThrow(/audience must be/);
		await expect(refuse({ iss: 'https://evil.example' })).rejects.toThrow(/not issued by GitHub/);
		await expect(refuse({ exp: Math.floor(Date.now() / 1000) - 3600 })).rejects.toThrow(/expired/);
		await expect(refuse({}, 'unknown-kid')).rejects.toThrow(/unknown key/);
		const forged = `${oidcToken({}).split('.').slice(0, 2).join('.')}.${Buffer.from('nope').toString('base64url')}`;
		await expect(core.registry.authorize(login(forged), HOST, [])).rejects.toThrow(/signature/);
	});
});

describe('resource-scoped access', () => {
	test('a repository binding covers only that registry repository', () => {
		const scopedOwner = buildPrincipal({
			kind: 'user',
			userId: 'user_scope_owner',
			orgId: 'org_scope',
			role: 'owner',
		});
		core.registry.issueToken({ kind: 'principal', principal: scopedOwner }, HOST, ['repository:scope/visible:push']);
		core.registry.issueToken({ kind: 'principal', principal: scopedOwner }, HOST, ['repository:scope/hidden:push']);
		const visible = opened.sqlite
			.query<{ id: string }, [string]>('SELECT id FROM registry_repositories WHERE name = ?')
			.get('scope/visible')!;
		expect(visible.id).toBeTruthy();

		core.ctx.iam.bind(scopedOwner, {
			principalType: 'user',
			principalId: 'user_scope_owner',
			roleId: 'owner',
			scope: { type: 'org' },
		});
		core.ctx.iam.bind(scopedOwner, {
			principalType: 'user',
			principalId: 'user_registry_guest',
			roleId: 'viewer',
			scope: { type: 'repository', id: visible.id },
		});

		const guest = buildPrincipal({
			kind: 'user',
			userId: 'user_registry_guest',
			orgId: 'org_scope',
			role: 'viewer',
		});
		expect(core.registry.repository(guest, 'scope/visible').name).toBe('scope/visible');
		expect(core.registry.pins(guest, 'scope/visible')).toEqual([]);
		expect(() => core.registry.repository(guest, 'scope/hidden')).toThrow(/image:pull/);
		expect(() => core.registry.pins(guest, 'scope/hidden')).toThrow(/image:pull/);
	});
});
