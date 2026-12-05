#!/usr/bin/env bun
/**
 * Build a self-contained executable JS bundle that runs on the host's shared Bun runtime.
 *
 * Why instead of `bun build --compile`: every `--compile` executable embeds an entire ~85 MB
 * copy of the Bun runtime. Shipping `yoal-agent`, `yoal-helper` and `yoal-updated` that way
 * duplicated ~255 MB of identical runtime bytes in every release tarball and across every slot on
 * disk, and prevented the OS from sharing Bun's read-only text pages between Yoal's processes.
 *
 * Output format: a POSIX `/bin/sh` + JavaScript polyglot header at byte 0 followed by the
 * minified single-file Bun bundle (`// @bun`), chmod 0755. Linux executes it directly via
 * `execve` (including through symlinks like `yoal-builder -> yoal-agent`), `exec` replaces the
 * shell in place with the host's Bun (`/opt/yoal/runtime/bin/bun`, falling back to `PATH`), and
 * the bundle has zero external imports so a broken release can never affect `yoal-updated`.
 *
 * Usage:
 *   bun scripts/build-executable.ts <entry> --outfile <path> [--define KEY=VALUE ...]
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const POLYGLOT_HEADER = [
	'#!/bin/sh',
	'":" //; b="${YOAL_BUN_BIN:-/opt/yoal/runtime/bin/bun}"; [ -x "$b" ] || b="$(command -v bun)"; exec "$b" "$0" "$@"',
].join('\n');

export interface BuildExecutableOptions {
	entry: string;
	outfile: string;
	define?: Record<string, string>;
	minify?: boolean;
}

/** Strip a leading shebang from a bundle so `#!` only ever appears at byte 0. */
export function stripLeadingShebang(code: string): string {
	return code.startsWith('#!') ? code.slice(code.indexOf('\n') + 1) : code;
}

/** Wrap a single-file Bun bundle in the executable polyglot header. */
export function wrapExecutableBundle(bundleCode: string): string {
	const body = stripLeadingShebang(bundleCode);
	const marker = body.startsWith('// @bun') ? '' : '// @bun\n';
	return `${POLYGLOT_HEADER}\n${marker}${body}`;
}

export async function buildExecutable(options: BuildExecutableOptions): Promise<{ bytes: number; outfile: string }> {
	const result = await Bun.build({
		entrypoints: [resolve(options.entry)],
		target: 'bun',
		minify: options.minify ?? true,
		define: options.define,
	});
	if (!result.success) {
		const details = result.logs.map((entry) => entry.message).join('\n');
		throw new Error(`bun build failed for ${options.entry}: ${details || 'unknown error'}`);
	}
	const output = result.outputs[0];
	if (!output) throw new Error(`bun build produced no output for ${options.entry}`);
	const wrapped = wrapExecutableBundle(await output.text());
	const outfile = resolve(options.outfile);
	mkdirSync(dirname(outfile), { recursive: true });
	writeFileSync(outfile, wrapped, { mode: 0o755 });
	chmodSync(outfile, 0o755);
	return { bytes: Buffer.byteLength(wrapped), outfile };
}

function parseArgs(argv: string[]): BuildExecutableOptions {
	let entry = '';
	let outfile = '';
	const define: Record<string, string> = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === '--outfile') {
			outfile = argv[++i] ?? '';
		} else if (arg === '--define') {
			const spec = argv[++i] ?? '';
			const eq = spec.indexOf('=');
			if (eq <= 0) throw new Error(`invalid --define "${spec}" (expected KEY=VALUE)`);
			define[spec.slice(0, eq)] = spec.slice(eq + 1);
		} else if (arg.startsWith('-')) {
			throw new Error(`unknown option ${arg}`);
		} else if (!entry) {
			entry = arg;
		} else {
			throw new Error(`unexpected argument ${arg}`);
		}
	}
	if (!entry || !outfile) {
		throw new Error('usage: bun scripts/build-executable.ts <entry> --outfile <path> [--define KEY=VALUE ...]');
	}
	return { entry, outfile, define };
}

if (import.meta.main) {
	const options = parseArgs(process.argv.slice(2));
	const { bytes, outfile } = await buildExecutable(options);
	const kb = (bytes / 1024).toFixed(1);
	console.log(`built ${outfile} (${kb} KiB)`);
}
