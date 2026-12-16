/**
 * How Yoal guesses to build a repository (docs/GITHUB.md §9, D172, D390–D391).
 *
 * Pure, so the dashboard, REST and MCP agree and every branch is covered by fixture tests
 * (`build-detect.test.ts`). The order is fixed and deliberate:
 *
 *   1. a compose file whose services are all prebuilt images → the compose runtime;
 *   2. a Wrangler config → a function, bundled on the Builder like `yoal deploy` does;
 *   3. a Dockerfile, when this install can build images → a container built in a pipeline job;
 *   4. `package.json` → a JavaScript framework, installed with the package manager its lockfile
 *      names (bun, npm, pnpm, yarn);
 *   5. Python, Go, Ruby, Rust → a process app;
 *   6. Hugo, plain HTML;
 *   7. nothing → no guess: the person picks a preset (never a silent "static").
 */

export const frameworkIds = [
	'vite',
	'astro',
	'sveltekit-static',
	'sveltekit-node',
	'nextjs',
	'nuxt',
	'gatsby',
	'create-react-app',
	'docusaurus',
	'vitepress',
	'eleventy',
	'hugo',
	'bun-server',
	'node-server',
	'static-html',
	'python',
	'django',
	'fastapi',
	'go',
	'ruby',
	'rails',
	'rust',
	'dockerfile',
	'compose',
	'function',
	'other',
] as const;
export type FrameworkId = (typeof frameworkIds)[number];

/**
 * `container` builds the repository's Dockerfile in a pipeline job (D392); `compose` deploys its
 * compose file (D391); `function` bundles a Wrangler project on the Builder (D393).
 */
export const importRuntimes = ['static', 'process', 'container', 'compose', 'function'] as const;
export type ImportRuntime = (typeof importRuntimes)[number];

export const packageManagers = ['bun', 'npm', 'pnpm', 'yarn'] as const;
export type PackageManager = (typeof packageManagers)[number];

export interface FrameworkPreset {
	id: FrameworkId;
	label: string;
	runtime: ImportRuntime;
	/** Empty for runtimes the Builder does not run a command for (container, compose). */
	buildCommand: string;
	/** Relative to the root directory; its contents become the release. */
	outputDir: string;
	/** Process apps: the start command (argv, run inside the release). Absent = `bun run start`. */
	command?: string[];
	engine?: 'bun' | 'node';
	port?: number;
	/**
	 * Process apps: false when the server listens on `PORT` itself (Go, Rust) instead of adopting
	 * the activated socket on fd 3 (D121). Absent = on.
	 */
	socketActivation?: boolean;
	/** Process apps: plain variables the start command needs (e.g. `PYTHONPATH`). */
	env?: Record<string, string>;
	/** One line the dashboard shows under the preset: what the Builder or node must have. */
	note?: string;
}

/** Compose files Yoal looks for, in Docker Compose's own order of preference. */
export const COMPOSE_FILE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'] as const;
/** Wrangler configs `yoal deploy` reads (TOML is not supported, D113). */
export const WRANGLER_FILE_NAMES = ['wrangler.jsonc', 'wrangler.json'] as const;
/** Small files detection reads besides `package.json`, when they exist at the root directory. */
export const DETECT_TEXT_FILES = ['requirements.txt', 'pyproject.toml', 'manage.py', 'Gemfile', 'Cargo.toml', 'go.mod'] as const;

/** Where `yoal functions bundle` writes a Builder-made function bundle (D393). */
export const FUNCTION_BUNDLE_DIR = '.yoal/function';
/** Where compiled-language presets put the binary, so the release is not the whole checkout. */
const BINARY_OUT_DIR = '.yoal/out';
/** Python dependencies are installed next to the app, so the release carries them. */
const PYTHON_DEPS_DIR = '.python';

// ---------------------------------------------------------------- package managers

interface PackageJsonLike {
	name?: unknown;
	packageManager?: unknown;
	scripts?: Record<string, unknown>;
	dependencies?: Record<string, unknown>;
	devDependencies?: Record<string, unknown>;
}

/** `pnpm@9.15.0+sha512.…` → `{ name: 'pnpm', version: '9.15.0' }`. */
function packageManagerField(value: unknown): { name: PackageManager; version: string | null } | null {
	if (typeof value !== 'string') return null;
	const match = /^(bun|npm|pnpm|yarn)(?:@([0-9][0-9A-Za-z.+-]*))?$/.exec(value.trim());
	if (!match) return null;
	const version = match[2]?.split('+')[0] ?? null;
	return { name: match[1] as PackageManager, version: version && /^[0-9]+(\.[0-9]+){0,2}([-.][0-9A-Za-z.]+)?$/.test(version) ? version : null };
}

export interface PackageManagerChoice {
	name: PackageManager;
	/** From `packageManager` in package.json, when it pins one. */
	version: string | null;
	/** What decided it, for the dashboard: `bun.lock`, `packageManager`, or `default`. */
	from: string;
	/** Yarn 2+ ("berry"): `--immutable` and a different CLI package. */
	berry?: boolean;
	/** The lockfile present, so a preset picked later in the dashboard keeps a frozen install. */
	lockfile?: string | null;
}

const LOCKFILES: Record<PackageManager, readonly string[]> = {
	bun: ['bun.lock', 'bun.lockb'],
	pnpm: ['pnpm-lock.yaml'],
	yarn: ['yarn.lock'],
	npm: ['package-lock.json', 'npm-shrinkwrap.json'],
};

/**
 * The package manager a repository uses: the `packageManager` field first (Corepack's own rule),
 * then the lockfile, else Bun (which every Builder has).
 */
export function detectPackageManager(files: Iterable<string>, packageJson: unknown): PackageManagerChoice {
	const list = [...files];
	const lower = new Set(list.map((name) => name.toLowerCase()));
	const choice = choosePackageManager(list, packageJson);
	return { ...choice, lockfile: LOCKFILES[choice.name]?.find((name) => lower.has(name)) ?? null };
}

function choosePackageManager(files: Iterable<string>, packageJson: unknown): PackageManagerChoice {
	const names = new Set([...files].map((name) => name.toLowerCase()));
	const pkg = (packageJson && typeof packageJson === 'object' ? packageJson : null) as PackageJsonLike | null;
	const field = packageManagerField(pkg?.packageManager);
	const yarnBerry = (version: string | null) => names.has('.yarnrc.yml') || (version !== null && Number(version.split('.')[0]) >= 2);
	if (field) {
		const choice: PackageManagerChoice = { name: field.name, version: field.version, from: 'packageManager' };
		if (field.name === 'yarn') choice.berry = yarnBerry(field.version);
		return choice;
	}
	if (names.has('bun.lock') || names.has('bun.lockb')) return { name: 'bun', version: null, from: names.has('bun.lock') ? 'bun.lock' : 'bun.lockb' };
	if (names.has('pnpm-lock.yaml')) return { name: 'pnpm', version: null, from: 'pnpm-lock.yaml' };
	if (names.has('yarn.lock')) return { name: 'yarn', version: null, from: 'yarn.lock', berry: yarnBerry(null) };
	if (names.has('package-lock.json') || names.has('npm-shrinkwrap.json'))
		return { name: 'npm', version: null, from: names.has('package-lock.json') ? 'package-lock.json' : 'npm-shrinkwrap.json' };
	return { name: 'bun', version: null, from: 'default' };
}

export interface PackageManagerCommands {
	install: string;
	/** `run <script>`. */
	run(script: string): string;
	/** Run a package binary (`bunx`, `npx`, …). */
	exec(command: string): string;
}

/**
 * Commands for a package manager. pnpm and Yarn are fetched with `npx` (the pinned Node.js ships
 * npm, and Node 25+ no longer bundles Corepack), at the version `packageManager` pins.
 */
export function packageManagerCommands(choice: PackageManagerChoice, files: Iterable<string> = []): PackageManagerCommands {
	const names = new Set([...files].map((name) => name.toLowerCase()));
	if (choice.lockfile) names.add(choice.lockfile.toLowerCase());
	switch (choice.name) {
		case 'npm': {
			const locked = names.has('package-lock.json') || names.has('npm-shrinkwrap.json');
			return { install: locked ? 'npm ci' : 'npm install', run: (script) => `npm run ${script}`, exec: (command) => `npx --yes ${command}` };
		}
		case 'pnpm': {
			const pnpm = `npx --yes pnpm@${choice.version ?? '10'}`;
			return {
				install: `${pnpm} install${names.has('pnpm-lock.yaml') || choice.from === 'pnpm-lock.yaml' ? ' --frozen-lockfile' : ''}`,
				run: (script) => `${pnpm} run ${script}`,
				exec: (command) => `${pnpm} exec ${command}`,
			};
		}
		case 'yarn': {
			const yarn = choice.berry ? `npx --yes -p @yarnpkg/cli-dist@${choice.version ?? '4'} yarn` : `npx --yes yarn@${choice.version ?? '1'}`;
			const locked = names.has('yarn.lock') || choice.from === 'yarn.lock';
			return {
				install: `${yarn} install${locked ? (choice.berry ? ' --immutable' : ' --frozen-lockfile') : ''}`,
				run: (script) => `${yarn} run ${script}`,
				exec: (command) => (choice.berry ? `${yarn} exec ${command}` : `${yarn} run ${command}`),
			};
		}
		default:
			return {
				install: names.has('bun.lock') || names.has('bun.lockb') ? 'bun install --frozen-lockfile' : 'bun install',
				run: (script) => `bun run ${script}`,
				exec: (command) => `bunx ${command}`,
			};
	}
}

// ---------------------------------------------------------------- presets

const BUN: PackageManagerChoice = { name: 'bun', version: null, from: 'default' };

/** JavaScript presets for one package manager. */
function jsPresets(pm: PackageManagerCommands): Pick<Record<FrameworkId, FrameworkPreset>, JsFrameworkId> {
	const build = `${pm.install} && ${pm.run('build')}`;
	return {
		vite: { id: 'vite', label: 'Vite', runtime: 'static', buildCommand: build, outputDir: 'dist' },
		astro: { id: 'astro', label: 'Astro', runtime: 'static', buildCommand: build, outputDir: 'dist' },
		'sveltekit-static': { id: 'sveltekit-static', label: 'SvelteKit (static)', runtime: 'static', buildCommand: build, outputDir: 'build' },
		'sveltekit-node': {
			id: 'sveltekit-node',
			label: 'SvelteKit (Node adapter)',
			runtime: 'process',
			buildCommand: build,
			outputDir: '.',
			command: ['bun', 'build/index.js'],
			port: 3000,
		},
		nextjs: { id: 'nextjs', label: 'Next.js', runtime: 'process', buildCommand: build, outputDir: '.', engine: 'node', port: 3000 },
		nuxt: { id: 'nuxt', label: 'Nuxt (static)', runtime: 'static', buildCommand: `${pm.install} && ${pm.exec('nuxi generate')}`, outputDir: '.output/public' },
		gatsby: { id: 'gatsby', label: 'Gatsby', runtime: 'static', buildCommand: build, outputDir: 'public' },
		'create-react-app': { id: 'create-react-app', label: 'Create React App', runtime: 'static', buildCommand: build, outputDir: 'build' },
		docusaurus: { id: 'docusaurus', label: 'Docusaurus', runtime: 'static', buildCommand: build, outputDir: 'build' },
		vitepress: {
			id: 'vitepress',
			label: 'VitePress',
			runtime: 'static',
			buildCommand: `${pm.install} && ${pm.exec('vitepress build docs')}`,
			outputDir: 'docs/.vitepress/dist',
		},
		eleventy: { id: 'eleventy', label: 'Eleventy', runtime: 'static', buildCommand: `${pm.install} && ${pm.exec('@11ty/eleventy')}`, outputDir: '_site' },
		'bun-server': { id: 'bun-server', label: 'Bun server', runtime: 'process', buildCommand: pm.install, outputDir: '.', port: 3000 },
		'node-server': { id: 'node-server', label: 'Node.js server', runtime: 'process', buildCommand: pm.install, outputDir: '.', engine: 'node', port: 3000 },
		function: {
			id: 'function',
			label: 'Function (Wrangler)',
			runtime: 'function',
			// `yoal` is on every node's PATH; the bundler runs inside the build sandbox (D393).
			buildCommand: `${pm.install} && yoal functions bundle --out ${FUNCTION_BUNDLE_DIR}`,
			outputDir: FUNCTION_BUNDLE_DIR,
			note: 'Bundled on the Builder with the same pinned bundler as yoal deploy.',
		},
		other: { id: 'other', label: 'Other', runtime: 'static', buildCommand: build, outputDir: 'dist' },
	};
}
type JsFrameworkId =
	| 'vite'
	| 'astro'
	| 'sveltekit-static'
	| 'sveltekit-node'
	| 'nextjs'
	| 'nuxt'
	| 'gatsby'
	| 'create-react-app'
	| 'docusaurus'
	| 'vitepress'
	| 'eleventy'
	| 'bun-server'
	| 'node-server'
	| 'function'
	| 'other';

const PYTHON_ENV = { PYTHONPATH: PYTHON_DEPS_DIR, PYTHONUNBUFFERED: '1' };
const PYTHON_NOTE = 'Needs python3 with pip on the Builder and the same Python on the node that runs it.';

/**
 * Presets the dashboard offers, written for Bun. `detectBuild` returns them rewritten for the
 * repository's package manager and, for Python, Ruby and Rust, its entry point.
 */
export const FRAMEWORK_PRESETS: Record<FrameworkId, FrameworkPreset> = {
	...jsPresets(packageManagerCommands(BUN)),
	hugo: { id: 'hugo', label: 'Hugo', runtime: 'static', buildCommand: 'hugo --minify', outputDir: 'public', note: 'Needs hugo on the Builder.' },
	'static-html': { id: 'static-html', label: 'Plain HTML', runtime: 'static', buildCommand: 'true', outputDir: '.' },
	// Python servers adopt the activated socket: Gunicorn `--bind fd://3`, Uvicorn `--fd 3` (D121).
	python: {
		id: 'python',
		label: 'Python (WSGI, Gunicorn)',
		runtime: 'process',
		buildCommand: `python3 -m pip install --target ${PYTHON_DEPS_DIR} -r requirements.txt gunicorn`,
		outputDir: '.',
		command: ['python3', '-m', 'gunicorn', '--bind', 'fd://3', 'app:app'],
		port: 8000,
		env: PYTHON_ENV,
		note: PYTHON_NOTE,
	},
	django: {
		id: 'django',
		label: 'Django',
		runtime: 'process',
		buildCommand: `python3 -m pip install --target ${PYTHON_DEPS_DIR} -r requirements.txt gunicorn`,
		outputDir: '.',
		command: ['python3', '-m', 'gunicorn', '--bind', 'fd://3', 'app.wsgi'],
		port: 8000,
		env: PYTHON_ENV,
		note: PYTHON_NOTE,
	},
	fastapi: {
		id: 'fastapi',
		label: 'FastAPI (ASGI, Uvicorn)',
		runtime: 'process',
		buildCommand: `python3 -m pip install --target ${PYTHON_DEPS_DIR} -r requirements.txt uvicorn`,
		outputDir: '.',
		command: ['python3', '-m', 'uvicorn', '--fd', '3', 'main:app'],
		port: 8000,
		env: PYTHON_ENV,
		note: PYTHON_NOTE,
	},
	// Go and Rust binaries usually listen on PORT; socket activation stays off for them.
	go: {
		id: 'go',
		label: 'Go',
		runtime: 'process',
		buildCommand: `CGO_ENABLED=0 go build -trimpath -o ${BINARY_OUT_DIR}/app .`,
		outputDir: BINARY_OUT_DIR,
		command: ['./app'],
		port: 8080,
		socketActivation: false,
		note: 'Needs go on the Builder. The server listens on $PORT (127.0.0.1).',
	},
	// Puma adopts systemd's activated sockets itself (LISTEN_FDS).
	ruby: {
		id: 'ruby',
		label: 'Ruby (Rack, Puma)',
		runtime: 'process',
		buildCommand: 'bundle config set --local path vendor/bundle && bundle config set --local without "development test" && bundle install',
		outputDir: '.',
		command: ['bundle', 'exec', 'puma'],
		port: 9292,
		env: { RACK_ENV: 'production' },
		note: 'Needs ruby and bundler on the Builder and the same Ruby on the node; add puma to the Gemfile.',
	},
	rails: {
		id: 'rails',
		label: 'Ruby on Rails',
		runtime: 'process',
		buildCommand:
			'bundle config set --local path vendor/bundle && bundle config set --local without "development test" && bundle install && SECRET_KEY_BASE_DUMMY=1 RAILS_ENV=production bundle exec rails assets:precompile',
		outputDir: '.',
		command: ['bundle', 'exec', 'puma', '-C', 'config/puma.rb'],
		port: 3000,
		env: { RAILS_ENV: 'production', RAILS_LOG_TO_STDOUT: '1', RAILS_SERVE_STATIC_FILES: '1' },
		note: 'Needs ruby and bundler on the Builder and the same Ruby on the node. Add SECRET_KEY_BASE as a project secret.',
	},
	rust: {
		id: 'rust',
		label: 'Rust',
		runtime: 'process',
		buildCommand: `cargo build --release && mkdir -p ${BINARY_OUT_DIR} && cp target/release/app ${BINARY_OUT_DIR}/app`,
		outputDir: BINARY_OUT_DIR,
		command: ['./app'],
		port: 8080,
		socketActivation: false,
		note: 'Needs cargo on the Builder. The server listens on $PORT (127.0.0.1).',
	},
	dockerfile: {
		id: 'dockerfile',
		label: 'Dockerfile (container)',
		runtime: 'container',
		buildCommand: '',
		outputDir: '.',
		port: 8080,
		note: 'A pipeline job builds the image with BuildKit, pushes it to this install’s registry and deploys it.',
	},
	compose: {
		id: 'compose',
		label: 'Docker Compose',
		runtime: 'compose',
		buildCommand: '',
		outputDir: '.',
		note: 'Every service must use a prebuilt image; Yoal deploys the file as one stack.',
	},
};

/** Presets grouped for the dashboard's picker, in the order they are offered. */
export const FRAMEWORK_GROUPS: ReadonlyArray<{ label: string; ids: readonly FrameworkId[] }> = [
	{
		label: 'JavaScript',
		ids: ['vite', 'astro', 'sveltekit-static', 'sveltekit-node', 'nextjs', 'nuxt', 'gatsby', 'create-react-app', 'docusaurus', 'vitepress', 'eleventy', 'bun-server', 'node-server', 'function'],
	},
	{ label: 'Other languages', ids: ['python', 'django', 'fastapi', 'go', 'ruby', 'rails', 'rust'] },
	{ label: 'Containers', ids: ['dockerfile', 'compose'] },
	{ label: 'Static', ids: ['hugo', 'static-html', 'other'] },
];

// ---------------------------------------------------------------- detection

export interface BuildDetectInput {
	/** File and directory names at the root directory. */
	files: string[];
	packageJson: unknown;
	/** Contents of the `DETECT_TEXT_FILES` that exist (absent = not read or not there). */
	texts?: Partial<Record<string, string>>;
	/**
	 * The compose file found, if any, and whether a service in it uses `build:` (unsupported: the
	 * Dockerfile route builds images instead).
	 */
	compose?: { path: string; usesBuild: boolean } | null;
	/** False when this install cannot build images (no registry, or no pipeline runner). */
	imageBuilds?: boolean;
}

export interface BuildDetection {
	preset: FrameworkPreset;
	/**
	 * False when nothing matched: `preset` is then `other` and the dashboard asks the person to
	 * pick one instead of deploying a guess.
	 */
	matched: boolean;
	/** JavaScript repositories: the package manager the commands use. */
	packageManager: PackageManagerChoice | null;
	/** Why this preset, in a few words (`package.json depends on astro`). */
	reason: string;
	/** Other presets that also fit (a Dockerfile next to a package.json, …). */
	alternatives: FrameworkId[];
	/** The files that decided it, for the dashboard. */
	dockerfile: string | null;
	composeFile: string | null;
	wranglerFile: string | null;
}

function lowerSet(files: string[]): Set<string> {
	return new Set(files.map((name) => name.toLowerCase()));
}

function findName(files: string[], candidates: readonly string[]): string | null {
	const lower = new Map(files.map((name) => [name.toLowerCase(), name]));
	for (const candidate of candidates) {
		const found = lower.get(candidate.toLowerCase());
		if (found) return found;
	}
	return null;
}

/** Package names a requirements.txt or pyproject.toml mentions, lower case. */
export function pythonDependencies(texts: Partial<Record<string, string>>): Set<string> {
	const deps = new Set<string>();
	const add = (spec: string) => {
		const name = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(spec)?.[1];
		if (name) deps.add(name.toLowerCase().replace(/_/g, '-'));
	};
	for (const line of (texts['requirements.txt'] ?? '').split(/\r?\n/)) {
		const text = line.replace(/#.*$/, '').trim();
		if (text && !text.startsWith('-')) add(text);
	}
	const pyproject = texts['pyproject.toml'] ?? '';
	// `dependencies = ["fastapi>=0.110", "uvicorn[standard]"]` (PEP 621) and Poetry's table keys.
	const start = /^\s*dependencies\s*=\s*\[/m.exec(pyproject);
	if (start) {
		// Strings until the list's own closing bracket (extras like `uvicorn[standard]` sit inside quotes).
		const rest = pyproject.slice(start.index + start[0].length);
		for (const match of rest.matchAll(/\s*(?:(["'])([^"']*)\1\s*,?|(\]))/gy)) {
			if (match[3]) break;
			add(match[2]!);
		}
	}
	const poetry = /^\[tool\.poetry\.dependencies\]\s*\n([\s\S]*?)(?:^\[|$(?![\s\S]))/m.exec(pyproject)?.[1];
	if (poetry) for (const line of poetry.split(/\r?\n/)) if (/^\s*[A-Za-z0-9]/.test(line) && !/^\s*python\s*=/.test(line)) add(line);
	return deps;
}

/** `[package] name = "x"` from a Cargo.toml; null for a virtual workspace. */
export function cargoPackageName(text: string | undefined): string | null {
	if (!text) return null;
	const section = /^\[package\]\s*\n([\s\S]*?)(?:^\[|$(?![\s\S]))/m.exec(text)?.[1];
	const name = section ? /^\s*name\s*=\s*["']([A-Za-z0-9_-]+)["']/m.exec(section)?.[1] : undefined;
	return name ?? null;
}

/** The binary name `[[bin]]` declares first, else the package name. */
function cargoBinaryName(text: string | undefined): string | null {
	if (!text) return null;
	const bin = /^\[\[bin\]\]\s*\n([\s\S]*?)(?:^\[|$(?![\s\S]))/m.exec(text)?.[1];
	const name = bin ? /^\s*name\s*=\s*["']([A-Za-z0-9_-]+)["']/m.exec(bin)?.[1] : undefined;
	return name ?? cargoPackageName(text);
}

/** `os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'mysite.settings')` → `mysite`. */
export function djangoProjectModule(managePy: string | undefined): string | null {
	const match = managePy ? /DJANGO_SETTINGS_MODULE['"]\s*,\s*['"]([A-Za-z_][A-Za-z0-9_]*)\.settings['"]/.exec(managePy) : null;
	return match?.[1] ?? null;
}

const gemDeclared = (gemfile: string, name: string) => new RegExp(`^\\s*gem\\s+['"]${name}['"]`, 'm').test(gemfile);

function result(
	preset: FrameworkPreset,
	reason: string,
	extra: Partial<Omit<BuildDetection, 'preset' | 'reason'>> = {},
): BuildDetection {
	return {
		preset,
		matched: extra.matched ?? true,
		packageManager: extra.packageManager ?? null,
		reason,
		alternatives: extra.alternatives ?? [],
		dockerfile: extra.dockerfile ?? null,
		composeFile: extra.composeFile ?? null,
		wranglerFile: extra.wranglerFile ?? null,
	};
}

/**
 * Guess how to build the root directory of a repository from its file names, its `package.json`
 * and a few small manifests. Every field of the returned preset can be changed before deploying.
 */
export function detectBuild(input: BuildDetectInput): BuildDetection {
	const files = lowerSet(input.files);
	const texts = input.texts ?? {};
	const imageBuilds = input.imageBuilds !== false;
	const dockerfile = findName(input.files, ['Dockerfile', 'Containerfile']);
	const wranglerFile = findName(input.files, WRANGLER_FILE_NAMES);
	const compose = input.compose ?? null;
	const found = { dockerfile, composeFile: compose?.path ?? null, wranglerFile };
	const alternatives: FrameworkId[] = [];
	if (dockerfile && imageBuilds) alternatives.push('dockerfile');

	// 1. Compose first: the file describes the whole stack. A `build:` service cannot run as a
	// compose import; with a Dockerfile, that one image is built instead.
	if (compose && !compose.usesBuild)
		return result(FRAMEWORK_PRESETS.compose, `${compose.path} lists prebuilt images`, { ...found, alternatives: alternatives.filter((id) => id !== 'compose') });
	if (compose) alternatives.push('compose');

	const pkg = (input.packageJson && typeof input.packageJson === 'object' ? input.packageJson : null) as PackageJsonLike | null;
	const pmChoice = pkg || wranglerFile ? detectPackageManager(input.files, input.packageJson) : null;
	const pm = jsPresets(packageManagerCommands(pmChoice ?? BUN, input.files));

	// 2. A Wrangler config is a function, whatever else the directory holds.
	if (wranglerFile) return result(pm.function, `${wranglerFile} is a Workers project`, { ...found, packageManager: pmChoice, alternatives });

	// 3. Dockerfile next: the author already said how the app runs.
	if (dockerfile && imageBuilds) {
		const reason = compose?.usesBuild ? `${compose.path} builds from ${dockerfile}; the image is built instead` : `${dockerfile} describes the image`;
		const others = languageDetection(input, files, texts, pkg, pm, pmChoice);
		return result(FRAMEWORK_PRESETS.dockerfile, reason, {
			...found,
			packageManager: pmChoice,
			alternatives: [...alternatives.filter((id) => id !== 'dockerfile'), ...(others?.preset.id && others.preset.id !== 'other' ? [others.preset.id] : [])],
		});
	}

	const language = languageDetection(input, files, texts, pkg, pm, pmChoice);
	if (language) return { ...language, ...found, alternatives: [...alternatives, ...language.alternatives] };
	return result(FRAMEWORK_PRESETS.other, 'Nothing Yoal recognises at this directory', { ...found, matched: false, alternatives });
}

function languageDetection(
	input: BuildDetectInput,
	files: Set<string>,
	texts: Partial<Record<string, string>>,
	pkg: PackageJsonLike | null,
	pm: ReturnType<typeof jsPresets>,
	pmChoice: PackageManagerChoice | null,
): BuildDetection | null {
	// 4. JavaScript.
	if (pkg) {
		const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
		const has = (name: string) => Object.hasOwn(deps, name);
		const scripts = pkg.scripts ?? {};
		const script = (name: string) => (typeof scripts[name] === 'string' ? (scripts[name] as string) : null);
		const js = (preset: FrameworkPreset, reason: string, matched = true) => result(preset, reason, { packageManager: pmChoice, matched });
		const dep = (name: string, preset: FrameworkPreset) => (has(name) ? js(preset, `package.json depends on ${name}`) : null);
		const framework =
			dep('next', pm.nextjs) ??
			dep('nuxt', pm.nuxt) ??
			(has('@sveltejs/kit')
				? has('@sveltejs/adapter-node') || has('svelte-adapter-bun')
					? js(pm['sveltekit-node'], 'SvelteKit with a server adapter')
					: js(pm['sveltekit-static'], 'package.json depends on @sveltejs/kit')
				: null) ??
			dep('astro', pm.astro) ??
			dep('gatsby', pm.gatsby) ??
			dep('@docusaurus/core', pm.docusaurus) ??
			dep('vitepress', pm.vitepress) ??
			dep('@11ty/eleventy', pm.eleventy) ??
			dep('react-scripts', pm['create-react-app']) ??
			dep('vite', pm.vite);
		if (framework) return framework;
		// A server without a build step: run it as a process app.
		if (!script('build') && (script('start') || files.has('index.ts') || files.has('server.ts') || files.has('index.js') || files.has('server.js'))) {
			const bunFirst = pmChoice?.name === 'bun' && (pmChoice.from !== 'default' || has('@types/bun') || has('bun-types'));
			return bunFirst ? js(pm['bun-server'], 'a Bun server without a build step') : js(pm['node-server'], 'a Node.js server without a build step');
		}
		// A build script with no framework Yoal knows: build it, but the output directory is a guess.
		if (script('build')) return js(pm.other, 'package.json has a build script; check the output directory', false);
		return js(pm.other, 'package.json names no framework or build script', false);
	}

	// 5. Other languages.
	if (files.has('requirements.txt') || files.has('pyproject.toml')) return pythonDetection(files, texts);
	if (files.has('go.mod')) {
		const hasMain = input.files.some((name) => name === 'main.go');
		const preset = hasMain
			? FRAMEWORK_PRESETS.go
			: { ...FRAMEWORK_PRESETS.go, buildCommand: FRAMEWORK_PRESETS.go.buildCommand.replace(/ \.$/, ' ./cmd/...') };
		return result(preset, hasMain ? 'go.mod with main.go' : 'go.mod; set the package to build', { matched: hasMain || files.has('cmd') });
	}
	if (files.has('gemfile')) {
		const gemfile = texts.Gemfile ?? '';
		if (gemDeclared(gemfile, 'rails') || files.has('bin') && files.has('config.ru') && /rails/i.test(gemfile))
			return result(FRAMEWORK_PRESETS.rails, 'Gemfile depends on rails');
		return result(FRAMEWORK_PRESETS.ruby, files.has('config.ru') ? 'Gemfile and config.ru (Rack)' : 'Gemfile; add a config.ru for Puma', {
			matched: files.has('config.ru'),
		});
	}
	if (files.has('cargo.toml')) {
		const binary = cargoBinaryName(texts['Cargo.toml']);
		const locked = files.has('cargo.lock') ? ' --locked' : '';
		const preset: FrameworkPreset = {
			...FRAMEWORK_PRESETS.rust,
			buildCommand: `cargo build --release${locked} && mkdir -p ${BINARY_OUT_DIR} && cp target/release/${binary ?? 'app'} ${BINARY_OUT_DIR}/app`,
		};
		return result(preset, binary ? `Cargo.toml builds ${binary}` : 'Cargo workspace; set the binary to copy', { matched: binary !== null });
	}

	// 6. Static sites.
	if (files.has('hugo.toml') || files.has('hugo.yaml') || (files.has('config.toml') && files.has('content')))
		return result(FRAMEWORK_PRESETS.hugo, 'Hugo configuration');
	if (files.has('index.html')) return result(FRAMEWORK_PRESETS['static-html'], 'index.html at the root');
	return null;
}

function pythonDetection(files: Set<string>, texts: Partial<Record<string, string>>): BuildDetection {
	const deps = pythonDependencies(texts);
	const requirements = files.has('requirements.txt');
	// pyproject without requirements.txt: install the project itself, which pulls its dependencies.
	const install = (server: string) =>
		`python3 -m pip install --target ${PYTHON_DEPS_DIR} ${requirements ? '-r requirements.txt' : '.'}${deps.has(server) ? '' : ` ${server}`}`;
	const entry = (names: string[]) => names.find((name) => files.has(`${name}.py`)) ?? names[0]!;
	if (deps.has('django') || files.has('manage.py')) {
		const module = djangoProjectModule(texts['manage.py']);
		return result(
			{
				...FRAMEWORK_PRESETS.django,
				buildCommand: `${install('gunicorn')} && PYTHONPATH=${PYTHON_DEPS_DIR} python3 manage.py collectstatic --noinput`,
				command: ['python3', '-m', 'gunicorn', '--bind', 'fd://3', `${module ?? 'app'}.wsgi`],
				env: { ...PYTHON_ENV, ...(module ? { DJANGO_SETTINGS_MODULE: `${module}.settings` } : {}) },
			},
			module ? `Django project ${module}` : 'Django; set the project module in the start command',
			{ matched: module !== null },
		);
	}
	if (deps.has('fastapi') || deps.has('starlette') || deps.has('uvicorn')) {
		const module = entry(['main', 'app', 'server']);
		return result(
			{ ...FRAMEWORK_PRESETS.fastapi, buildCommand: install('uvicorn'), command: ['python3', '-m', 'uvicorn', '--fd', '3', `${module}:app`] },
			`ASGI app (${[...deps].find((name) => ['fastapi', 'starlette', 'uvicorn'].includes(name))})`,
		);
	}
	const module = entry(['app', 'main', 'wsgi', 'server']);
	const known = deps.has('flask') || deps.has('gunicorn') || files.has(`${module}.py`);
	return result(
		{ ...FRAMEWORK_PRESETS.python, buildCommand: install('gunicorn'), command: ['python3', '-m', 'gunicorn', '--bind', 'fd://3', `${module}:app`] },
		deps.has('flask') ? 'Flask app' : 'Python dependencies; check the WSGI entry point',
		{ matched: known },
	);
}

/** The preset alone, for callers that only need it (kept for older call sites). */
export function detectFramework(input: { files: string[]; packageJson: unknown }): FrameworkPreset {
	return detectBuild({ ...input, imageBuilds: false }).preset;
}

/** A preset rewritten for a package manager (the dashboard does this when the person picks one). */
export function presetFor(id: FrameworkId, packageManager: PackageManagerChoice | null, files: string[] = []): FrameworkPreset {
	const preset = FRAMEWORK_PRESETS[id];
	if (!packageManager) return preset;
	const js = jsPresets(packageManagerCommands(packageManager, files)) as Partial<Record<FrameworkId, FrameworkPreset>>;
	return js[id] ?? preset;
}
