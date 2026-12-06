import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PipelineJobClaim } from '@yoal/contracts';
import { runAction } from './actions.ts';
import { checkBuildArgs } from './image-build.ts';
import { testHost } from './image-test-fixtures.ts';
import { jobClaim } from './test-server.ts';

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('input parsing', () => {
	test('build-args never carry a secret value', () => {
		const secrets = [{ id: 'token', value: 'hunter2' }];
		expect(checkBuildArgs(['A=1'], () => false, secrets)).toEqual(['A=1']);
		expect(() => checkBuildArgs(['TOKEN=hunter2'], () => false, secrets)).toThrow(/must not contain secrets/);
		expect(() => checkBuildArgs(['X=masked'], (text) => text.includes('masked'), [])).toThrow(/must not contain secrets/);
		expect(() => checkBuildArgs(['bad line'], () => false, [])).toThrow(/KEY=VALUE/);
	});
});

const DIGEST = `sha256:${'b'.repeat(64)}`;

/** A fake `buildctl`/`docker` that records its argv, env, DOCKER_CONFIG and secret files. */
function fakeTool(bin: string, name: string, log: string): void {
	writeFileSync(
		join(bin, name),
		`#!/bin/sh
{ for arg in "$@"; do echo "ARG $arg"; done
  echo "BUILDKIT_HOST=$BUILDKIT_HOST"
  echo "CONFIG $(cat "$DOCKER_CONFIG/config.json" 2>/dev/null)"
} >> "${log}"
prev=""
for arg in "$@"; do
  case "$prev" in --metadata-file) printf '{"containerimage.digest":"${DIGEST}"}' > "$arg" ;; esac
  case "$arg" in id=*,src=*) src="\${arg#*,src=}"; echo "SECRET \${arg%%,src=*} $(cat "$src")" >> "${log}" ;; esac
  prev="$arg"
done
case "$1" in image) echo '["ghcr.io/acme/api@${DIGEST}"]' ;; *) echo "building..." ;; esac
`,
		{ mode: 0o755 },
	);
}

function setup(claimPatch: Partial<PipelineJobClaim> = {}, tool: 'buildctl' | 'docker' = 'buildctl') {
	const dir = mkdtempSync(join(tmpdir(), 'yoal-build-image-'));
	dirs.push(dir);
	const workspace = join(dir, 'workspace');
	const bin = join(dir, 'bin');
	mkdirSync(workspace, { recursive: true });
	mkdirSync(bin);
	writeFileSync(join(workspace, 'Dockerfile'), 'FROM scratch\n');
	const log = join(dir, 'calls.log');
	fakeTool(bin, tool, log);
	const claim: PipelineJobClaim = { ...jobClaim({ steps: [] }), registry: { host: 'registry.test', namespace: 'registry.test/acme', push: true }, buildkit: true, ...claimPatch };
	const host = testHost({ claim, workspace, temp: join(dir, 'tmp'), env: { PATH: `${bin}:/usr/bin:/bin`, BUILDKIT_HOST: 'unix:///tmp/fake.sock' } });
	const calls = () => readFileSync(log, 'utf8');
	const args = () =>
		calls()
			.split('\n')
			.filter((line) => line.startsWith('ARG '))
			.map((line) => line.slice(4));
	return { host, calls, args, temp: join(dir, 'tmp') };
}

describe('yoal/build-image with BuildKit', () => {
	test('pushes to the platform registry as the job, with cache, attestations and secret mounts', async () => {
		const { host, calls, args, temp } = setup();
		const result = await runAction(
			'yoal/build-image',
			{ tags: 'registry/api:abc', secrets: 'npmrc=s3cr3t-npm', 'build-args': 'MODE=prod', platforms: 'native', target: 'runtime' },
			host,
		);
		expect(host.lines.join('\n')).not.toContain('s3cr3t-npm');
		expect(result).toEqual({
			outcome: 'success',
			outputs: { digest: DIGEST, image: `registry.test/acme/api@${DIGEST}`, tags: 'registry.test/acme/api:abc' },
		});
		const argv = args();
		expect(argv).toContain('type=registry,ref=registry.test/acme/api:buildcache-trusted,mode=max');
		expect(argv).toContain('type=registry,ref=registry.test/acme/api:buildcache-trusted');
		expect(argv).toContain('attest:provenance=mode=min');
		expect(argv).toContain('attest:sbom=');
		expect(argv).toContain('target=runtime');
		expect(argv).toContain('build-arg:MODE=prod');
		expect(argv).toContain('type=image,"name=registry.test/acme/api:abc",push=true');
		expect(argv.some((arg) => arg.startsWith('platform='))).toBe(false);
		const log = calls();
		expect(log).toContain('BUILDKIT_HOST=unix:///tmp/fake.sock');
		expect(log).toContain('SECRET id=npmrc s3cr3t-npm');
		const auth = Buffer.from('job.job_test1:job-token-123').toString('base64');
		expect(log).toContain(`CONFIG {"auths":{"registry.test":{"auth":"${auth}"}}}`);
		// Auth, secrets and metadata are gone after the step.
		expect(readdirSync(temp).filter((name) => name.startsWith('build-image-'))).toEqual([]);
	});

	test('untrusted runs never export cache and cannot push to the platform registry', async () => {
		const pr = { trust: 'untrusted' as const, checkout: { ref: 'refs/pull/7/merge', sha: 'a'.repeat(40) }, registry: { host: 'registry.test', namespace: 'registry.test/acme', push: false } };
		const refused = setup(pr);
		expect((await runAction('yoal/build-image', { tags: 'registry/api:pr' }, refused.host)).outcome).toBe('failure');
		expect(refused.host.lines.join('\n')).toContain('cannot push');

		const { host, args } = setup(pr);
		const result = await runAction('yoal/build-image', { tags: 'registry/api:pr', push: 'false' }, host);
		expect(result.outcome).toBe('success');
		expect(result.outputs.digest).toBe('');
		const argv = args();
		expect(argv.some((arg) => arg === '--export-cache')).toBe(false);
		expect(argv).toContain('type=registry,ref=registry.test/acme/api:buildcache-untrusted-refs-pull-7-merge');
		expect(argv).toContain('type=registry,ref=registry.test/acme/api:buildcache-trusted');
		expect(argv.some((arg) => arg.startsWith('attest:'))).toBe(false);
	});
});
