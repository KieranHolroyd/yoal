import { cp, mkdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs, rejectExtraPositionals, type FlagSpec } from '../args.ts';
import { CliError } from '../errors.ts';
import { buildFunctionBundle } from '../function-bundle.ts';
import { formatBytes, printJson } from '../output.ts';
import { findWranglerConfig, resolveWranglerConfig } from '../wrangler.ts';

/**
 * `yoal functions bundle` (D393): build the exact bundle `yoal deploy` uploads for a Workers
 * project, without a control plane. Git builds of function projects run it inside the Builder's
 * sandbox (the build command the import sets), so the Builder's zip is the same modules, assets
 * and `yoal-function.json` a local deploy makes. Project secret names come from `--secret` and
 * from `YOAL_PROJECT_SECRETS`, which the Builder sets from the project's own secrets.
 */
export const bundleUsage = `Usage: yoal functions bundle [dir] --out <dir> [options]

Bundle a Workers project (wrangler.jsonc or wrangler.json) the way yoal deploy does, and write
the deployable bundle (modules, assets and yoal-function.json) to --out. Nothing is uploaded.

Options:
      --out <dir>              Where to write the bundle (replaced if it exists; required)
      --wrangler <path>        Use this wrangler config instead of the one in [dir]
      --secret <NAME>          Bind a project secret by name (repeatable); also read from
                               YOAL_PROJECT_SECRETS (comma-separated)
      --json                   Print the manifest summary as JSON
  -h, --help                   Show this help

Examples:
  yoal functions bundle --out .yoal/function
  yoal functions bundle ./worker --out dist/function --secret API_KEY`;

const flags: FlagSpec = {
	out: { type: 'string' },
	wrangler: { type: 'string' },
	secret: { type: 'string', multiple: true },
	json: { type: 'boolean' },
	help: { type: 'boolean', short: 'h' },
};

const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;

/** Secret names from flags and the Builder's env, deduplicated; malformed names are refused. */
export function bundleSecretNames(flagValues: string[], env: string | undefined): string[] {
	const names = [...flagValues, ...(env ?? '').split(',')].map((name) => name.trim()).filter(Boolean);
	for (const name of names) if (!SECRET_NAME.test(name)) throw new CliError(`"${name}" is not a secret name (UPPER_SNAKE_CASE).`, { code: 'usage' });
	return [...new Set(names)];
}

/** `path` is `root` or below it. */
export function inside(root: string, path: string): boolean {
	const rel = relative(root, path);
	return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export async function bundleFunction(argv: string[]): Promise<void> {
	const args = parseArgs(argv, flags);
	if (args.boolean('help')) {
		console.log(bundleUsage);
		return;
	}
	rejectExtraPositionals(args, 1, 'Usage: yoal functions bundle [dir] --out <dir>');
	const out = args.string('out');
	if (!out) throw new CliError('--out <dir> is required.', { code: 'usage' });
	const dir = resolve(args.positionals[0] ?? '.');
	const wranglerFlag = args.string('wrangler');
	const config = wranglerFlag ? await resolveWranglerConfig(wranglerFlag) : await findWranglerConfig(dir);
	// A git build must not pick up a config from outside its checkout.
	if (!config || (!wranglerFlag && !inside(dir, dirname(config.path))))
		throw new CliError(`No wrangler.jsonc or wrangler.json in ${dir}.`, { code: 'wrangler_config' });
	const outDir = resolve(out);
	if (inside(outDir, dir)) throw new CliError('--out must not contain the project directory.', { code: 'usage' });

	const log = (message: string) => console.error(message);
	const projectSecrets = bundleSecretNames(args.strings('secret'), process.env.YOAL_PROJECT_SECRETS);
	const bundle = await buildFunctionBundle({ config, log, projectSecrets });
	try {
		for (const warning of bundle.warnings.slice(0, 5)) log(`Note: ${warning}`);
		await rm(outDir, { recursive: true, force: true });
		await mkdir(dirname(outDir), { recursive: true });
		await cp(await realpath(bundle.dir), outDir, { recursive: true, dereference: false });
	} finally {
		await bundle.cleanup().catch(() => undefined);
	}
	const summary = {
		out: outDir,
		main: bundle.manifest.main,
		modules: bundle.moduleCount,
		assets: bundle.assetCount,
		assetBytes: bundle.assetBytes,
		secrets: projectSecrets,
	};
	if (args.boolean('json')) return printJson(summary);
	console.log(
		`Bundled ${bundle.manifest.main}: ${bundle.moduleCount} module(s), ${bundle.assetCount} asset file(s) (${formatBytes(bundle.assetBytes)}) → ${relative(process.cwd(), outDir) || '.'}`,
	);
}
