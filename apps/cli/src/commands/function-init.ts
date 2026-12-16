import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseArgs, rejectExtraPositionals, requirePositional, type FlagSpec } from '../args.ts';
import { CliError, UsageError } from '../errors.ts';
import { mapWranglerBindings } from '../function-bundle.ts';
import { ENV_FILE, INIT_BINDINGS, parseInitBindings, renderEnvFile, scaffoldFunction } from '../function-init.ts';
import { printJson } from '../output.ts';
import { findWranglerConfig, readWranglerConfig, resolveWranglerConfig } from '../wrangler.ts';
import { assertProjectSlug, authenticatedClient } from './common.ts';

/** The kinds with their default names, wrapped to the help column. */
const bindingKinds = wrap(
	Object.entries(INIT_BINDINGS).map(([kind, name]) => `${kind} (${name})`),
	64,
).join('\n                               ');

function wrap(items: string[], width: number): string[] {
	const lines: string[] = [];
	let current = '';
	for (const item of items) {
		const next = current ? `${current}, ${item}` : item;
		if (next.length > width && current) {
			lines.push(`${current},`);
			current = item;
		} else current = next;
	}
	if (current) lines.push(current);
	return lines;
}

export const initUsage = `Usage: yoal function init <name> [--binding <kind>[:NAME]]… [--dir <path>]

Write a new function project: wrangler.jsonc, src/index.ts (a Worker that uses each binding),
${ENV_FILE} (typed env for those bindings), tsconfig.json and .gitignore. Then deploy it with
\`yoal deploy\` from the new directory. <name> is the project slug the first deploy creates.

Options:
  -b, --binding <kind>[:NAME]  Add a binding (repeatable, or comma-separated). Kinds and default names:
                               ${bindingKinds}
      --dir <path>             Where to write (default ./<name>)
      --force                  Overwrite files that already exist
      --json                   Print the written files and next steps as JSON
  -h, --help                   Show this help

Examples:
  yoal function init api
  yoal function init api --binding kv,d1 --binding secret:STRIPE_KEY
  yoal function init site --binding assets --dir .`;

export const typesUsage = `Usage: yoal function types [--wrangler <path>] [--project <slug>] [--out <file>]

Regenerate ${ENV_FILE} next to wrangler.jsonc: the Yoal binding types and an \`interface Env\` for
the bindings the config declares, mapped the same way \`yoal deploy\` maps them.

Options:
      --wrangler <path>        Use this wrangler.jsonc (default: found from the current directory up)
  -p, --project <slug>         Also type the project's own secrets, which deploy binds automatically
      --out <file>             Write here instead of ${ENV_FILE} next to the config (- for stdout)
      --json                   Print the bindings as JSON instead of writing the file
  -h, --help                   Show this help`;

const initFlags: FlagSpec = {
	binding: { type: 'string', short: 'b', multiple: true },
	dir: { type: 'string' },
	force: { type: 'boolean' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const typesFlags: FlagSpec = {
	wrangler: { type: 'string' },
	project: { type: 'string', short: 'p' },
	out: { type: 'string' },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

export async function initFunction(argv: string[]): Promise<void> {
	const args = parseArgs(argv, initFlags);
	if (args.boolean('help')) {
		console.log(initUsage);
		return;
	}
	const line = 'Usage: yoal function init <name> [--binding <kind>[:NAME]] [--dir <path>]';
	rejectExtraPositionals(args, 1, line);
	const name = requirePositional(args, 0, `function name.\n\n${line}`);
	assertProjectSlug(name);
	let bindings;
	try {
		bindings = parseInitBindings(args.strings('binding'));
	} catch (error) {
		throw new UsageError((error as Error).message);
	}

	const dir = resolve(args.string('dir') ?? name);
	const scaffold = scaffoldFunction({ name, bindings });
	const paths = Object.keys(scaffold.files);
	if (!args.boolean('force')) {
		const taken: string[] = [];
		for (const path of paths) if (await exists(join(dir, path))) taken.push(path);
		if (taken.length)
			throw new CliError(`${relative(process.cwd(), dir) || '.'} already has ${taken.join(', ')}. Use --force to overwrite.`, {
				code: 'exists',
			});
	}
	for (const [path, content] of Object.entries(scaffold.files)) {
		const target = join(dir, path);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, content);
	}

	// `cd` only when the files went somewhere other than the current directory.
	const shown = relative(process.cwd(), dir);
	const steps = scaffold.nextSteps
		.map((step) => (step === `cd ${name}` ? (shown ? `cd ${shown}` : '') : step))
		.filter(Boolean);
	if (args.boolean('json')) {
		printJson({ name, dir, files: paths, bindings, nextSteps: steps });
		return;
	}
	console.log(`Created function ${name} in ${shown || '.'}:`);
	for (const path of paths) console.log(`  ${path}`);
	console.log('\nNext:');
	for (const step of steps) console.log(`  ${step}`);
}

export async function functionTypes(argv: string[]): Promise<void> {
	const args = parseArgs(argv, typesFlags);
	if (args.boolean('help')) {
		console.log(typesUsage);
		return;
	}
	rejectExtraPositionals(args, 0, 'Usage: yoal function types [--wrangler <path>] [--project <slug>] [--out <file>]');
	const wranglerFlag = args.string('wrangler');
	const config = wranglerFlag ? await resolveWranglerConfig(wranglerFlag) : await findWranglerConfig(process.cwd());
	if (!config)
		throw new CliError('No wrangler.jsonc or wrangler.json here or in a parent directory. Run `yoal function init <name>` to start one.', {
			code: 'wrangler_config',
		});
	const label = basename(config.path);
	const parsed = await readWranglerConfig(config);

	let projectSecrets: string[] = [];
	const project = args.string('project');
	if (project) {
		const client = await authenticatedClient();
		const { project: view } = await client.getProject(project);
		if (view.id) {
			const { secrets } = await client.listSecrets({ projectId: view.id });
			projectSecrets = [...new Set(secrets.filter((secret) => secret.projectId === view.id).map((secret) => secret.name))];
		}
	}

	const { bindings } = mapWranglerBindings(parsed, {
		label,
		workerName: typeof parsed.name === 'string' ? parsed.name : undefined,
		projectSecrets,
	});
	if (args.boolean('json')) {
		printJson({ config: config.path, bindings });
		return;
	}
	const content = renderEnvFile(bindings, { source: label });
	const out = args.string('out');
	if (out === '-') {
		process.stdout.write(content);
		return;
	}
	const target = out ? resolve(out) : join(dirname(config.path), ENV_FILE);
	await writeFile(target, content);
	const typed = bindings.filter((binding) => binding.type !== 'cache').length;
	console.log(`Wrote ${relative(process.cwd(), target) || target}: ${typed} binding${typed === 1 ? '' : 's'} on Env.`);
	// A missing directory listing is not worth failing over; this only nudges tsconfig users.
	const siblings = await readdir(dirname(target)).catch(() => [] as string[]);
	if (!siblings.includes('tsconfig.json'))
		console.log(`Include ${basename(target)} in your tsconfig.json (or reference it) so editors pick it up.`);
}
