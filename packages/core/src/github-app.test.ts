import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-github-app-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
const WEBHOOK_SECRET = 'app-webhook-secret-0123456789';
const INSTALLATION = 7;

interface Call {
	method: string;
	url: string;
	auth: string;
	body: Record<string, unknown> | null;
}
const calls: Call[] = [];
let tokenCounter = 0;
let userInstallations: number[] = [INSTALLATION];
let repositorySelection = 'all';

const installation = () => ({
	id: INSTALLATION,
	account: { login: 'Acme', id: 99, type: 'Organization', avatar_url: 'https://avatars.test/acme' },
	repository_selection: repositorySelection,
	permissions: { contents: 'read', metadata: 'read', statuses: 'write', pull_requests: 'read', deployments: 'write', administration: 'write' },
	suspended_at: null,
});

const githubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
	const url = String(input);
	const method = init?.method ?? 'GET';
	const headers = new Headers(init?.headers);
	const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
	calls.push({ method, url, auth: headers.get('authorization') ?? '', body });
	const path = url.replace(/^https:\/\/(api\.)?github\.com/, '');
	if (method === 'GET' && path === '/app')
		return Response.json({ id: 42, slug: 'yoal-test', name: 'Yoal test', html_url: 'https://github.com/apps/yoal-test', owner: { login: 'Acme' }, client_id: 'Iv1.client' });
	if (method === 'POST' && path === '/app-manifests/manifest-code-123/conversions')
		return Response.json(
			{ id: 42, slug: 'yoal-test', name: 'Yoal test', html_url: 'https://github.com/apps/yoal-test', owner: { login: 'Acme' }, pem: PEM, webhook_secret: WEBHOOK_SECRET, client_id: 'Iv1.client', client_secret: 'client-secret-xyz' },
			{ status: 201 },
		);
	if (method === 'GET' && path.startsWith('/app/installations?')) return Response.json([installation()]);
	if (method === 'GET' && path === `/app/installations/${INSTALLATION}`) return Response.json(installation());
	if (method === 'POST' && path === `/app/installations/${INSTALLATION}/access_tokens`) {
		const repositories = body?.repositories as string[] | undefined;
		if (repositories?.includes('private-elsewhere')) return Response.json({ message: 'There is at least one repository that does not exist or is not accessible' }, { status: 422 });
		return Response.json({ token: `ghs_${++tokenCounter}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() }, { status: 201 });
	}
	if (method === 'GET' && path.startsWith('/installation/repositories'))
		return Response.json({
			total_count: 2,
			repositories: [
				{ id: 1, name: 'app', full_name: 'Acme/app', owner: { login: 'Acme' }, private: true, default_branch: 'main', clone_url: 'https://github.com/Acme/app.git', html_url: 'https://github.com/Acme/app' },
				{ id: 2, name: 'docs', full_name: 'Acme/docs', owner: { login: 'Acme' }, private: false, default_branch: 'trunk', clone_url: 'https://github.com/Acme/docs.git', html_url: 'https://github.com/Acme/docs' },
			],
		});
	if (method === 'POST' && path === '/login/oauth/access_token') return Response.json({ access_token: 'gho_user' });
	if (method === 'GET' && path.startsWith('/user/installations')) return Response.json({ total_count: userInstallations.length, installations: userInstallations.map((id) => ({ id })) });
	if (method === 'POST' && /\/repos\/[^/]+\/[^/]+\/statuses\//.test(path)) return Response.json({ id: 1 }, { status: 201 });
	if (method === 'POST' && /\/repos\/[^/]+\/[^/]+\/deployments$/.test(path)) return Response.json({ id: 555 }, { status: 201 });
	if (method === 'POST' && /\/deployments\/555\/statuses$/.test(path)) return Response.json({ id: 1 }, { status: 201 });
	if (url.endsWith('/generate-jitconfig'))
		return Response.json({ runner: { id: 900, name: body?.name, status: 'offline', busy: false }, encoded_jit_config: 'jit-900' }, { status: 201 });
	return Response.json({ message: `Not Found: ${method} ${path}` }, { status: 404 });
}) as typeof fetch;

const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		githubFetch,
	},
});

const admin = buildPrincipal({ kind: 'user', userId: 'user_admin', orgId: 'org_1', role: 'owner', platformAdmin: true });
const orgOwner = buildPrincipal({ kind: 'user', userId: 'user_owner', orgId: 'org_1', role: 'owner' });
const otherOrg = buildPrincipal({ kind: 'user', userId: 'user_other', orgId: 'org_2', role: 'owner' });

function sign(body: string, secret = WEBHOOK_SECRET): string {
	return `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

function stateFrom(url: string): string {
	return new URL(url).searchParams.get('state')!;
}

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	calls.length = 0;
	userInstallations = [INSTALLATION];
	repositorySelection = 'all';
});

describe('app registration', () => {
	test('only a platform admin can start the manifest flow, and the state is bound to them', async () => {
		expect(() => core.githubApp.startManifest(orgOwner, { name: 'Yoal' })).toThrow('platform admin');
		const started = core.githubApp.startManifest(admin, { name: 'Yoal', owner: 'acme' });
		expect(started.postUrl).toStartWith('https://github.com/organizations/acme/settings/apps/new?state=');
		expect(JSON.parse(started.manifest).name).toBe('Yoal');
		const someoneElse = buildPrincipal({ kind: 'user', userId: 'user_x', orgId: 'org_1', role: 'owner', platformAdmin: true });
		await expect(core.githubApp.completeManifest(someoneElse, 'manifest-code-123', started.state)).rejects.toThrow('expired or was started by someone else');
		await expect(core.githubApp.completeManifest(admin, 'manifest-code-123', `${started.state}x`)).rejects.toThrow();

		const view = await core.githubApp.completeManifest(admin, 'manifest-code-123', started.state);
		expect(view).toMatchObject({ configured: true, appId: 42, slug: 'yoal-test', source: 'manifest', signInReady: true });
		expect(view.installUrl).toBe('https://github.com/apps/yoal-test/installations/new');
		expect(core.githubApp.oauthCredentials()).toEqual({ clientId: 'Iv1.client', clientSecret: 'client-secret-xyz' });
		// Secrets are sealed: nothing readable in the settings row.
		const row = opened.sqlite.query<{ value: string }, []>("SELECT value FROM settings WHERE key = 'github.app'").get()!;
		expect(row.value).not.toContain('BEGIN RSA PRIVATE KEY');
		expect(row.value).not.toContain(WEBHOOK_SECRET);
		expect(row.value).not.toContain('client-secret-xyz');
		// Non-admins never see the client id.
		expect(core.githubApp.view(orgOwner).clientId).toBeNull();
		expect(() => core.githubApp.startManifest(admin, { name: 'Again' })).toThrow('already connected');
	});
});

describe('webhook', () => {
	test('refuses unsigned or wrongly signed deliveries', async () => {
		const body = JSON.stringify({ zen: 'hi' });
		await expect(core.githubApp.handleWebhook(body, null, 'ping')).rejects.toMatchObject({ status: 401 });
		await expect(core.githubApp.handleWebhook(body, sign(body, 'wrong-secret-0123456789'), 'ping')).rejects.toMatchObject({ status: 401 });
		expect(await core.githubApp.handleWebhook(body, sign(body), 'ping')).toMatchObject({ accepted: true });
	});
});

describe('linking installations', () => {
	test('an org owner links an installation they can see; another org cannot take it', async () => {
		const url = core.githubApp.installUrl(orgOwner)!;
		const linked = await core.githubApp.completeInstallation(orgOwner, { installationId: INSTALLATION, code: 'oauth-code-123', state: stateFrom(url), setupAction: 'install' });
		expect(linked).toMatchObject({ id: INSTALLATION, orgId: 'org_1', account: { login: 'Acme', type: 'Organization' } });
		expect(linked.settingsUrl).toBe(`https://github.com/organizations/Acme/settings/installations/${INSTALLATION}`);
		const oauth = calls.find((call) => call.url === 'https://github.com/login/oauth/access_token')!;
		expect(oauth.body).toMatchObject({ client_id: 'Iv1.client', code: 'oauth-code-123' });
		expect(core.githubApp.installations(orgOwner).map((entry) => entry.id)).toEqual([INSTALLATION]);

		const otherUrl = core.githubApp.installUrl(otherOrg)!;
		await expect(core.githubApp.completeInstallation(otherOrg, { installationId: INSTALLATION, code: 'oauth-code-123', state: stateFrom(otherUrl) })).rejects.toThrow('another Yoal organisation');
		expect(core.githubApp.installations(otherOrg)).toEqual([]);
	});
});
