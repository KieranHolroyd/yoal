import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MEDIA_TYPES, RegistryClient, createImageIndex, sha256Digest } from './image-registry.ts';
import { startFakeRegistry, type FakeRegistry } from './image-test-fixtures.ts';

const registries: FakeRegistry[] = [];
const dirs: string[] = [];
afterEach(() => {
	for (const registry of registries.splice(0)) registry.stop();
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function registry(username = 'ci', password = 'pw-secret'): FakeRegistry {
	const fake = startFakeRegistry({ username, password });
	registries.push(fake);
	return fake;
}

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-image-index-'));
	dirs.push(dir);
	return dir;
}

function json(bytes: Uint8Array | undefined): Record<string, any> {
	return JSON.parse(new TextDecoder().decode(bytes!)) as Record<string, any>;
}

describe('createImageIndex against a registry with a token challenge', () => {
	test('joins a plain manifest and a BuildKit index (with attestation) into one OCI index', async () => {
		const fake = registry();
		const amd = fake.seedImage('acme/app', '1-x64', { os: 'linux', architecture: 'amd64' });
		const armImage = fake.seedImage('acme/app', null, { os: 'linux', architecture: 'arm64', variant: 'v8' });
		const armSize = fake.manifest('acme/app', armImage)!.bytes.byteLength;
		const attestation = fake.seedManifest('acme/app', null, MEDIA_TYPES.ociManifest, { schemaVersion: 2, mediaType: MEDIA_TYPES.ociManifest, layers: [] });
		const buildkitIndex = fake.seedManifest('acme/app', '1-arm64', MEDIA_TYPES.ociIndex, {
			schemaVersion: 2,
			mediaType: MEDIA_TYPES.ociIndex,
			manifests: [
				{ mediaType: MEDIA_TYPES.ociManifest, digest: armImage, size: armSize, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
				{
					mediaType: MEDIA_TYPES.ociManifest,
					digest: attestation.digest,
					size: attestation.size,
					platform: { os: 'unknown', architecture: 'unknown' },
					annotations: { 'vnd.docker.reference.digest': armImage, 'vnd.docker.reference.type': 'attestation-manifest' },
				},
			],
		});
		const client = new RegistryClient({ credentials: (host) => (host === fake.host ? { username: 'ci', password: 'pw-secret' } : null), tempDir: tempDir() });
		const result = await createImageIndex(client, { target: `${fake.host}/acme/app:1`, sources: [`${fake.host}/acme/app:1-x64`, buildkitIndex.digest], annotations: { 'org.opencontainers.image.revision': 'abc' } });

		const stored = fake.manifest('acme/app', '1')!;
		expect(stored.mediaType).toBe(MEDIA_TYPES.ociIndex);
		expect(result.digest).toBe(sha256Digest(stored.bytes));
		expect(result.image).toBe(`${fake.host}/acme/app@${result.digest}`);
		const index = json(stored.bytes);
		expect(index.mediaType).toBe(MEDIA_TYPES.ociIndex);
		expect(index.annotations).toEqual({ 'org.opencontainers.image.revision': 'abc' });
		expect(index.manifests.map((entry: any) => [entry.digest, entry.platform])).toEqual([
			[amd, { os: 'linux', architecture: 'amd64' }],
			[armImage, { os: 'linux', architecture: 'arm64', variant: 'v8' }],
			[attestation.digest, { os: 'unknown', architecture: 'unknown' }],
		]);
		expect(index.manifests[0].size).toBe(fake.manifest('acme/app', amd)!.bytes.byteLength);
		// The token dance happened, and object-storage redirects never saw the bearer token.
		expect(fake.tokenRequests.length).toBeGreaterThan(0);
		expect(fake.tokenRequests.flat()).toContain('repository:acme/app:pull,push');
		expect(fake.leakedAuth).toEqual([]);
	});
});
