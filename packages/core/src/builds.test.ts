import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const dir = mkdtempSync(join(tmpdir(), 'yoal-builds-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.now();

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
		now: () => clock,
	},
});

const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
const WEBHOOK_SECRET = 'webhook-secret-0123456789';
let slugCounter = 0;

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	opened.sqlite.run('DELETE FROM builds');
	clock = Date.now();
});

async function projectWithSource(options: { webhookSecret?: boolean } = {}): Promise<{
	project: ReturnType<typeof core.projects.requireRow>;
	builderNodeId: string;
}> {
	const slug = `build-app-${++slugCounter}`;
	const created = await core.projects.create(principal, {
		name: slug,
		slug,
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	core.builds.upsertGitSource(principal, core.projects.requireRow(principal, created.slug), {
		repoUrl: 'https://github.com/acme/app.git',
		branch: 'main',
		rootDir: '.',
		buildCommand: 'bun install && bun run build',
		outputDir: 'dist',
		...(options.webhookSecret === false ? {} : { webhookSecret: WEBHOOK_SECRET }),
		enabled: true,
	});
	const node = core.nodes.join({ token: core.nodes.createJoinToken(principal, `builder-${slugCounter}`).token, name: `builder-${slugCounter}` });
	core.nodes.setBuilder(principal, node.nodeId, true);
	return {
		project: core.projects.requireRow(principal, created.slug),
		builderNodeId: node.nodeId,
	};
}

describe('github webhook', () => {
	const payload = JSON.stringify({
		ref: 'refs/heads/main',
		after: 'abc123def456',
		head_commit: { message: 'Ship it' },
	});

	test('rejects an invalid signature', async () => {
		const { project } = await projectWithSource();
		await expect(core.builds.handleGithubWebhook(project, payload, 'sha256=deadbeef', 'push')).rejects.toMatchObject({
			code: 'unauthorized',
			status: 401,
		});
	});
});
