import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	cargoPackageName,
	COMPOSE_FILE_NAMES,
	DETECT_TEXT_FILES,
	detectBuild,
	detectFramework,
	detectPackageManager,
	djangoProjectModule,
	packageManagerCommands,
	presetFor,
	pythonDependencies,
	type BuildDetectInput,
} from './build-detect.ts';

const FIXTURES = join(import.meta.dir, '..', 'fixtures', 'build-detect');

/** Read a fixture directory the way `GithubImportService.detect` reads a repository. */
function fixture(name: string, options: { imageBuilds?: boolean } = {}): BuildDetectInput {
	const dir = join(FIXTURES, name);
	const files = readdirSync(dir);
	const read = (file: string) => readFileSync(join(dir, file), 'utf8');
	const packageJson = files.includes('package.json') ? JSON.parse(read('package.json')) : null;
	const texts: Record<string, string> = {};
	for (const file of DETECT_TEXT_FILES) if (files.includes(file)) texts[file] = read(file);
	const composeName = COMPOSE_FILE_NAMES.find((candidate) => files.includes(candidate));
	const compose = composeName ? { path: composeName, usesBuild: /^\s+build\s*:/m.test(read(composeName)) } : null;
	return { files, packageJson, texts, compose, imageBuilds: options.imageBuilds ?? true };
}

describe('package managers (D390)', () => {
	test('lockfiles pick the package manager', () => {
		expect(detectPackageManager(['pnpm-lock.yaml'], {}).name).toBe('pnpm');
		expect(detectPackageManager(['yarn.lock'], {}).name).toBe('yarn');
		expect(detectPackageManager(['package-lock.json'], {}).name).toBe('npm');
		expect(detectPackageManager(['bun.lock'], {}).name).toBe('bun');
		expect(detectPackageManager(['bun.lockb'], {}).name).toBe('bun');
		expect(detectPackageManager([], {})).toEqual({ name: 'bun', version: null, from: 'default', lockfile: null });
	});

	test('packageManager wins over the lockfile and pins the version', () => {
		expect(detectPackageManager(['package-lock.json'], { packageManager: 'pnpm@9.15.0+sha512.abc' })).toEqual({
			name: 'pnpm',
			version: '9.15.0',
			from: 'packageManager',
			lockfile: null,
		});
		// The lockfile is remembered so a preset picked later in the dashboard keeps a frozen install.
		const pinned = detectPackageManager(['yarn.lock'], { packageManager: 'yarn@1.22.22' });
		expect(pinned.lockfile).toBe('yarn.lock');
		expect(presetFor('vite', pinned).buildCommand).toContain('install --frozen-lockfile');
		expect(detectPackageManager(['yarn.lock'], { packageManager: 'yarn@4.5.1' })).toMatchObject({ name: 'yarn', berry: true });
		expect(detectPackageManager(['yarn.lock'], { packageManager: 'yarn@1.22.22' })).toMatchObject({ name: 'yarn', berry: false });
		// A malformed field is ignored, not trusted into a shell command.
		expect(detectPackageManager(['yarn.lock'], { packageManager: 'pnpm@9; rm -rf /' }).name).toBe('yarn');
	});

	test('commands follow the package manager', () => {
		expect(packageManagerCommands({ name: 'npm', version: null, from: 'package-lock.json' }, ['package-lock.json']).install).toBe('npm ci');
		expect(packageManagerCommands({ name: 'npm', version: null, from: 'default' }).install).toBe('npm install');
		expect(packageManagerCommands({ name: 'pnpm', version: '9.15.0', from: 'packageManager' }, ['pnpm-lock.yaml']).install).toBe(
			'npx --yes pnpm@9.15.0 install --frozen-lockfile',
		);
		const berry = packageManagerCommands({ name: 'yarn', version: '4.5.1', from: 'packageManager', berry: true }, ['yarn.lock']);
		expect(berry.install).toBe('npx --yes -p @yarnpkg/cli-dist@4.5.1 yarn install --immutable');
		expect(packageManagerCommands({ name: 'yarn', version: null, from: 'yarn.lock' }, ['yarn.lock']).run('build')).toBe('npx --yes yarn@1 run build');
		expect(packageManagerCommands({ name: 'bun', version: null, from: 'bun.lock' }, ['bun.lock']).install).toBe('bun install --frozen-lockfile');
	});
});

describe('detectBuild fixtures', () => {
	const cases: Array<[string, string, Partial<{ runtime: string; buildCommand: string; outputDir: string; command: string[] }>, string | null]> = [
		['vite-pnpm', 'vite', { runtime: 'static', buildCommand: 'npx --yes pnpm@10 install --frozen-lockfile && npx --yes pnpm@10 run build', outputDir: 'dist' }, 'pnpm'],
		['astro-npm', 'astro', { buildCommand: 'npm ci && npm run build' }, 'npm'],
		['next-yarn', 'nextjs', { runtime: 'process', buildCommand: 'npx --yes yarn@1 install --frozen-lockfile && npx --yes yarn@1 run build' }, 'yarn'],
		['next-berry', 'nextjs', { buildCommand: 'npx --yes -p @yarnpkg/cli-dist@4.5.1 yarn install --immutable && npx --yes -p @yarnpkg/cli-dist@4.5.1 yarn run build' }, 'yarn'],
		['sveltekit-bun', 'sveltekit-node', { runtime: 'process', buildCommand: 'bun install --frozen-lockfile && bun run build' }, 'bun'],
		['pnpm-pinned', 'vitepress', { buildCommand: 'npx --yes pnpm@9.15.0 install && npx --yes pnpm@9.15.0 exec vitepress build docs' }, 'pnpm'],
		['bun-server', 'bun-server', { runtime: 'process', buildCommand: 'bun install' }, 'bun'],
		['node-server', 'node-server', { runtime: 'process', buildCommand: 'npm ci' }, 'npm'],
		['flask', 'python', { runtime: 'process', command: ['python3', '-m', 'gunicorn', '--bind', 'fd://3', 'app:app'] }, null],
		['fastapi-pyproject', 'fastapi', { buildCommand: 'python3 -m pip install --target .python .', command: ['python3', '-m', 'uvicorn', '--fd', '3', 'main:app'] }, null],
		['django', 'django', { command: ['python3', '-m', 'gunicorn', '--bind', 'fd://3', 'mysite.wsgi'] }, null],
		['go', 'go', { runtime: 'process', buildCommand: 'CGO_ENABLED=0 go build -trimpath -o .yoal/out/app .', outputDir: '.yoal/out', command: ['./app'] }, null],
		['rails', 'rails', { runtime: 'process' }, null],
		['sinatra', 'ruby', { command: ['bundle', 'exec', 'puma'] }, null],
		['rust', 'rust', { buildCommand: 'cargo build --release --locked && mkdir -p .yoal/out && cp target/release/hello-api .yoal/out/app' }, null],
		['dockerfile-node', 'dockerfile', { runtime: 'container' }, 'bun'],
		['compose-images', 'compose', { runtime: 'compose' }, null],
		['compose-build', 'dockerfile', { runtime: 'container' }, null],
		['worker', 'function', { runtime: 'function', buildCommand: 'npm ci && yoal functions bundle --out .yoal/function', outputDir: '.yoal/function' }, 'npm'],
		['hugo', 'hugo', { runtime: 'static' }, null],
		['plain', 'static-html', { buildCommand: 'true', outputDir: '.' }, null],
	];

	for (const [name, id, preset, pm] of cases) {
		test(`${name} → ${id}`, () => {
			const detection = detectBuild(fixture(name));
			expect(detection.preset.id).toBe(id as never);
			expect(detection.preset).toMatchObject(preset);
			expect(detection.packageManager?.name ?? null).toBe(pm as never);
			expect(detection.matched).toBe(true);
			expect(detection.reason.length).toBeGreaterThan(0);
		});
	}

	test('nothing recognisable asks for a preset instead of guessing static', () => {
		const detection = detectBuild(fixture('empty'));
		expect(detection.matched).toBe(false);
		expect(detection.preset.id).toBe('other');
	});

	test('a build script with no known framework is built, but flagged as unmatched', () => {
		const detection = detectBuild(fixture('unknown-build'));
		expect(detection.matched).toBe(false);
		expect(detection.preset.buildCommand).toBe('bun install && bun run build');
	});

	test('Go without main.go and a Rust workspace need a person to finish the preset', () => {
		expect(detectBuild(fixture('go-cmd'))).toMatchObject({ matched: true, preset: { buildCommand: 'CGO_ENABLED=0 go build -trimpath -o .yoal/out/app ./cmd/...' } });
		expect(detectBuild(fixture('rust-workspace')).matched).toBe(false);
	});

	test('Go and Rust listen on PORT; Python and Ruby adopt the activated socket (D121)', () => {
		expect(detectBuild(fixture('go')).preset.socketActivation).toBe(false);
		expect(detectBuild(fixture('rust')).preset.socketActivation).toBe(false);
		expect(detectBuild(fixture('flask')).preset.socketActivation).toBeUndefined();
		expect(detectBuild(fixture('flask')).preset.env).toMatchObject({ PYTHONPATH: '.python' });
		expect(detectBuild(fixture('django')).preset.env).toMatchObject({ DJANGO_SETTINGS_MODULE: 'mysite.settings' });
	});

	test('a Dockerfile without image builds falls back to the language and offers no container', () => {
		const detection = detectBuild(fixture('dockerfile-node', { imageBuilds: false }));
		expect(detection.preset.id).toBe('vite');
		expect(detection.dockerfile).toBe('Dockerfile');
		expect(detection.alternatives).not.toContain('dockerfile');
	});

	test('a Dockerfile lists the language preset as an alternative', () => {
		expect(detectBuild(fixture('dockerfile-node')).alternatives).toContain('vite');
	});

	test('compose with build: is not a compose import but stays an alternative', () => {
		const detection = detectBuild(fixture('compose-build'));
		expect(detection.composeFile).toBe('docker-compose.yml');
		expect(detection.alternatives).toContain('compose');
		expect(detection.reason).toContain('docker-compose.yml builds from Dockerfile');
	});

	test('detectFramework keeps its old contract (no image builds)', () => {
		expect(detectFramework({ files: ['index.html'], packageJson: null }).id).toBe('static-html');
		expect(detectFramework({ files: ['Dockerfile', 'index.html'], packageJson: null }).id).toBe('static-html');
	});

	test('presetFor rewrites JavaScript presets for a package manager', () => {
		expect(presetFor('vite', { name: 'npm', version: null, from: 'package-lock.json' }, ['package-lock.json']).buildCommand).toBe('npm ci && npm run build');
		expect(presetFor('go', { name: 'npm', version: null, from: 'default' }).id).toBe('go');
	});
});

describe('manifest readers', () => {
	test('python dependencies from requirements.txt, PEP 621 and Poetry', () => {
		expect([...pythonDependencies({ 'requirements.txt': 'Flask==3\n# x\n-r other.txt\nstarlette_extra>=1' })]).toEqual(['flask', 'starlette-extra']);
		expect([...pythonDependencies({ 'pyproject.toml': '[project]\ndependencies = [\n  "fastapi>=0.1",\n  "uvicorn[standard]",\n]\n' })]).toEqual([
			'fastapi',
			'uvicorn',
		]);
		expect([...pythonDependencies({ 'pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.12"\ndjango = "^5"\n\n[build-system]\n' })]).toEqual(['django']);
	});

	test('cargo and django names', () => {
		expect(cargoPackageName('[package]\nname = "api"\n')).toBe('api');
		expect(cargoPackageName('[workspace]\n')).toBeNull();
		expect(djangoProjectModule("os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'site_x.settings')")).toBe('site_x');
	});
});
