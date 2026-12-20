/**
 * Latest wins for container and compose deploys: whatever order concurrent deploys finish in, an
 * app ends up running the one that started last; compose services are pinned to the digest their
 * tag pointed at, so a redeploy of a moved tag runs the new image; and a deploy that has not landed
 * never changes what runs.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore } from './index.ts';
import { SupersededError } from './errors.ts';
import { LocalObjectStore } from './object-store.ts';
import type { Core } from './index.ts';

const HOST = 'registry.example.com';
const digest = (char: string) => `sha256:${char.repeat(64)}`;

/** A fake registry: `tags` maps `<repository>:<tag>` to a digest; `gates` holds a lookup open. */
const tags = new Map<string, string>();
const gates = new Map<string, Promise<void>>();
const registryFetch = (async (input: string | URL | Request) => {
	const url = String(input instanceof Request ? input.url : input);
	const match = /^https:\/\/registry\.example\.com\/v2\/(.+)\/manifests\/(.+)$/.exec(url);
	if (!match) return new Response(null, { status: 404 });
	const key = `${match[1]}:${decodeURIComponent(match[2]!)}`;
	await gates.get(key);
	const found = tags.get(key);
	return found ? new Response(null, { status: 200, headers: { 'Docker-Content-Digest': found } }) : new Response(null, { status: 404 });
}) as typeof fetch;

/** Hold the registry lookup of `key` until the returned function is called. */
function hold(key: string): () => void {
	let release!: () => void;
	gates.set(key, new Promise<void>((resolve) => (release = resolve)));
	return () => {
		gates.delete(key);
		release();
	};
}

const dir = mkdtempSync(join(tmpdir(), 'yoal-deploy-latest-'));
const opened = createDb({ path: ':memory:' });
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		registryFetch,
	},
});
const principal = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner', platformAdmin: true });
let nodeToken = '';

const row = (slug: string) => core.projects.requireRow(principal, slug);
async function desired(slug: string) {
	const state = await core.nodes.desiredState(nodeToken);
	return state.workloads.find((workload) => workload.projectSlug === slug);
}

const stack = (webTag: string) => `
services:
  web:
    image: ${HOST}/acme/web:${webTag}
    ports: ["3000"]
    depends_on: [cache]
  cache:
    image: localhost/cache:1
x-yoal:
  routes:
    - service: web
      port: 3000
      primary: true
`;

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeAll(async () => {
	const joined = core.nodes.join({ token: core.nodes.createJoinToken(principal, 'edge').token, name: 'edge' });
	nodeToken = joined.token;
	core.nodes.update(principal, joined.nodeId, { sliceMemoryMb: 8192 });
	for (const [slug, runtime] of [
		['shop', 'container'],
		['stack', 'compose'],
	] as const)
		await core.projects.create(principal, { name: slug, slug, runtime, placement: 'auto', productionAccess: 'public', previewAccess: 'platform' });
});

describe('container deploys', () => {
	test('a deploy that finishes after a newer one has landed is refused, and the newer one keeps running', async () => {
		tags.set('acme/shop:1', digest('1'));
		await core.deployments.deployImage(principal, row('shop'), { image: `${HOST}/acme/shop:1` });

		tags.set('acme/shop:2', digest('2'));
		tags.set('acme/shop:3', digest('3'));
		const release = hold('acme/shop:2');
		const older = core.deployments.deployImage(principal, row('shop'), { image: `${HOST}/acme/shop:2` });
		// While v2 waits on its registry lookup, nothing about what runs has changed yet.
		expect((await desired('shop'))?.image).toBe(`${HOST}/acme/shop@${digest('1')}`);

		const newer = await core.deployments.deployImage(principal, row('shop'), { image: `${HOST}/acme/shop:3` });
		release();
		const refused = await older.then(
			() => null,
			(error: unknown) => error,
		);
		expect(refused).toBeInstanceOf(SupersededError);

		const project = row('shop');
		expect(project.productionDeploymentId).toBe(newer.id);
		expect(core.workloads.view(project)?.deploymentId).toBe(newer.id);
		expect(core.workloads.projectSpec(project)?.image).toBe(`${HOST}/acme/shop:3`);
		expect((await desired('shop'))?.image).toBe(`${HOST}/acme/shop@${digest('3')}`);
	});

	test('a deploy that finishes before a newer one lands is applied, then replaced by the newer one', async () => {
		tags.set('acme/shop:4', digest('4'));
		tags.set('acme/shop:5', digest('5'));
		const release = hold('acme/shop:5');
		const newer = core.deployments.deployImage(principal, row('shop'), { image: `${HOST}/acme/shop:5` });
		// Started after v5, so it is the latest: it lands even though v5 is still in flight.
		await expect(core.deployments.deployImage(principal, row('shop'), { image: `${HOST}/acme/shop:4` })).resolves.toBeDefined();
		release();
		await expect(newer).rejects.toBeInstanceOf(SupersededError);
		expect((await desired('shop'))?.image).toBe(`${HOST}/acme/shop@${digest('4')}`);
	});

	test('a rollback while a deploy is in flight is not undone by that deploy', async () => {
		tags.set('acme/shop:6', digest('6'));
		const release = hold('acme/shop:6');
		const inFlight = core.deployments.deployImage(principal, row('shop'), { image: `${HOST}/acme/shop:6` });
		await core.deployments.rollback(principal, row('shop'));
		const runningAfterRollback = core.workloads.view(row('shop'))?.deploymentId;
		release();
		await expect(inFlight).rejects.toBeInstanceOf(SupersededError);
		expect(core.workloads.view(row('shop'))?.deploymentId).toBe(runningAfterRollback!);
	});
});

describe('compose deploys', () => {
	test('each service runs the digest its tag points at; local images run by tag', async () => {
		tags.set('acme/web:latest', digest('a'));
		const deployment = await core.deployments.deployCompose(principal, row('stack'), { document: stack('latest') });
		const services = (await desired('stack'))?.compose?.services ?? [];
		expect(services.map((service) => [service.name, service.image])).toEqual([
			['web', `${HOST}/acme/web@${digest('a')}`],
			['cache', 'localhost/cache:1'],
		]);
		// The wire shape is what older agents and helpers already validate: no separate digest field.
		expect(services.every((service) => !('imageDigest' in service))).toBe(true);
		// The project keeps the file's tags; only the deployment is pinned.
		expect(core.workloads.projectSpec(row('stack'))?.compose?.services[0]?.image).toBe(`${HOST}/acme/web:latest`);
		expect(core.workloads.projectSpec(row('stack'))?.compose?.services[0]?.imageDigest).toBeUndefined();
		expect(core.workloads.view(row('stack'))?.deploymentId).toBe(deployment.id);
	});

	test('redeploying the same file after the tag moved runs the new image', async () => {
		const before = await desired('stack');
		tags.set('acme/web:latest', digest('b'));
		await core.deployments.deployCompose(principal, row('stack'), { document: stack('latest') });
		const after = await desired('stack');
		expect(after?.compose?.services[0]?.image).toBe(`${HOST}/acme/web@${digest('b')}`);
		// A new image is a new activation, so the node re-renders and restarts the service.
		expect(after?.activationVersion).not.toBe(before?.activationVersion);
	});

	test('a redeploy re-pins, and saving variables keeps the running pins', async () => {
		tags.set('acme/web:latest', digest('c'));
		await core.deployments.redeploy(principal, row('stack'));
		expect((await desired('stack'))?.compose?.services[0]?.image).toBe(`${HOST}/acme/web@${digest('c')}`);

		tags.set('acme/web:latest', digest('d'));
		await core.workloads.setVariables(principal, row('stack'), { env: { MODE: 'prod' }, secrets: [], newSecrets: [] });
		// A variable change restarts the stack on the same images, never onto the moved tag.
		expect((await desired('stack'))?.compose?.services[0]?.image).toBe(`${HOST}/acme/web@${digest('c')}`);
	});

	test('an older stack that finishes last does not replace the newer one', async () => {
		tags.set('acme/web:old', digest('e'));
		tags.set('acme/web:new', digest('f'));
		const release = hold('acme/web:old');
		const older = core.deployments.deployCompose(principal, row('stack'), { document: stack('old') });
		const newer = await core.deployments.deployCompose(principal, row('stack'), { document: stack('new') });
		release();
		await expect(older).rejects.toBeInstanceOf(SupersededError);
		expect(core.workloads.view(row('stack'))?.deploymentId).toBe(newer.id);
		expect((await desired('stack'))?.compose?.services[0]?.image).toBe(`${HOST}/acme/web@${digest('f')}`);
	});
});
