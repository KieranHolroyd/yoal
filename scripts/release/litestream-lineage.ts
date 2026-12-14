import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Which Litestream a host replicates its SQLite databases with (docs/build-plan/CONTROL-STANDBY-BUILD.md P1).
 *
 * - **0.3 lineage** (before): `/usr/local/bin/litestream` (or wherever `command -v` finds it) with
 *   `/etc/yoal/litestream.yml`, replicas under `yoal/sqlite/`.
 * - **0.5 lineage**: the Litestream the release ships at `<release>/litestream/litestream` (built in
 *   CI from a pinned commit), run as `<optDir>/current/litestream/litestream` with
 *   `/etc/yoal/litestream-v5.yml`, replicas under `yoal/sqlite-v5/`. 0.5 cannot read a 0.3 replica.
 *
 * A host is on the 0.5 lineage exactly when the release it runs ships the binary. The 0.3 configs
 * are never removed or rewritten here, so a rollback to a release without the binary renders the
 * 0.3 unit again and that lineage resumes. Anything that must know the live lineage (restore, the
 * drill) reads the installed unit's `ExecStart`, never which files exist.
 */

/** The bundled binary, relative to a release root (beside `caddy/caddy`). */
export const BUNDLED_LITESTREAM = join('litestream', 'litestream');
/** The path every source unit names; rewritten per host. */
export const LEGACY_LITESTREAM_BIN = '/usr/local/bin/litestream';
/** First line of a shipped 0.5 config. While it is unchanged, an update replaces the file. */
export const MANAGED_MARKER = '# Managed by Yoal: replaced on update while this first line is unchanged.';

/** Each database's config: the 0.3 file (left alone) and the 0.5 file (managed), under `etcDir`. */
export const LITESTREAM_CONFIGS = [
	{ unit: 'yoal-litestream.service', legacy: 'litestream.yml', v5: 'litestream-v5.yml' },
	{ unit: 'yoal-litestream-identity.service', legacy: 'litestream-identity.yml', v5: 'litestream-identity-v5.yml' },
] as const;

/** Where releases before P1 could ship a 0.3 binary; the follower's last-resort fallback. */
export const RELEASE_BIN_LITESTREAM = join('bin', 'litestream');

/**
 * The Litestream `yoal-control-follow` restores with (H41, D304): the 0.5 lineage — the release's
 * binary through `current` and `<etcDir>/litestream-v5.yml` — when both exist, because that is
 * where a 0.5 primary replicates. Only when either is absent, the 0.3 pair: `<optDir>/current/bin/
 * litestream` (else `/usr/local/bin/litestream`) with `<etcDir>/litestream.yml`. The two are
 * never mixed: 0.5 cannot read a 0.3 replica. `YOAL_LITESTREAM_BIN` / `YOAL_LITESTREAM_CONFIG`
 * still override each path when set.
 */
export function controlFollowLitestream(input: {
	optDir?: string;
	etcDir?: string;
	env?: Record<string, string | undefined>;
	exists?: (path: string) => boolean;
}): { bin: string; config: string; lineage: '0.5' | '0.3' } {
	const optDir = (input.optDir ?? '/opt/yoal').replace(/\/+$/, '');
	const etcDir = (input.etcDir ?? '/etc/yoal').replace(/\/+$/, '');
	const exists = input.exists ?? existsSync;
	const env = input.env ?? {};
	const main = LITESTREAM_CONFIGS[0];
	const v5Bin = join(optDir, 'current', BUNDLED_LITESTREAM);
	const v5Config = join(etcDir, main.v5);
	const lineage: '0.5' | '0.3' = exists(v5Bin) && exists(v5Config) ? '0.5' : '0.3';
	const releaseBin = join(optDir, 'current', RELEASE_BIN_LITESTREAM);
	const bin = lineage === '0.5' ? v5Bin : exists(releaseBin) ? releaseBin : LEGACY_LITESTREAM_BIN;
	const config = lineage === '0.5' ? v5Config : join(etcDir, main.legacy);
	return {
		bin: env.YOAL_LITESTREAM_BIN?.trim() || bin,
		config: env.YOAL_LITESTREAM_CONFIG?.trim() || config,
		lineage,
	};
}

/** The release's own Litestream, or null for a source build or a release from before P1. */
export function bundledLitestream(releaseDir: string): string | null {
	const path = join(releaseDir, BUNDLED_LITESTREAM);
	return existsSync(path) ? path : null;
}

/**
 * A Litestream unit for this host from the release's source unit. With `bundled`, ExecStart runs
 * the release's binary through the `current` link (so a release swap upgrades it, like Caddy) with
 * the 0.5 config. Otherwise the 0.3 unit as before, with the binary `command -v` found.
 */
export function renderLitestreamUnit(
	source: string,
	input: { bundled: boolean; optDir: string; etcDir?: string; systemBin?: string | null },
): string {
	const etcDir = (input.etcDir ?? '/etc/yoal').replace(/\/+$/, '');
	if (!input.bundled) {
		return input.systemBin && input.systemBin !== LEGACY_LITESTREAM_BIN ? source.replaceAll(LEGACY_LITESTREAM_BIN, input.systemBin) : source;
	}
	let body = source.replaceAll(LEGACY_LITESTREAM_BIN, `${input.optDir.replace(/\/+$/, '')}/current/${BUNDLED_LITESTREAM}`);
	for (const config of LITESTREAM_CONFIGS) {
		body = body.replaceAll(`-config /etc/yoal/${config.legacy}`, `-config ${etcDir}/${config.v5}`);
		if (etcDir !== '/etc/yoal') body = body.replaceAll(`-config ${etcDir}/${config.legacy}`, `-config ${etcDir}/${config.v5}`);
	}
	return body;
}

/**
 * Install each 0.5 config from the release (`<repo>/scripts/<v5>`) when it is missing, or when the
 * installed one still starts with the managed marker and differs. A file whose first line was
 * edited is the operator's and is kept. Written 0640 through a temporary file and a rename; `own`
 * sets root:yoal. Returns the paths written.
 */
export function ensureLitestreamV5Configs(input: { repoDir: string; etcDir: string; own?: (path: string) => void }): string[] {
	const written: string[] = [];
	for (const config of LITESTREAM_CONFIGS) {
		const source = join(input.repoDir, 'scripts', config.v5);
		if (!existsSync(source)) continue;
		const body = readFileSync(source, 'utf8');
		const target = join(input.etcDir, config.v5);
		if (existsSync(target)) {
			const current = readFileSync(target, 'utf8');
			if (current === body || !current.startsWith(MANAGED_MARKER)) continue;
		}
		writeFileSync(`${target}.tmp`, body, { mode: 0o640 });
		input.own?.(`${target}.tmp`);
		renameSync(`${target}.tmp`, target);
		written.push(target);
	}
	return written;
}
