#!/usr/bin/env bun
/**
 * CI: write and sign `manifest.json` for the release artifacts in a directory.
 *
 *   YOAL_RELEASE_SIGNING_KEY=<pkcs8 pem> bun scripts/release/manifest.ts \
 *     --version 0.6.4 --commit <sha> --repo owner/name --dir dist
 *
 * Refuses to publish a manifest the updater could not verify: the signature is checked against
 * the release keys compiled into the updater before anything is written.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPublicKey } from 'node:crypto';
import {
	BUILTIN_RELEASE_KEYS,
	MANIFEST_SCHEMA,
	sha256File,
	signManifest,
	verifyManifest,
	type BundledBinaries,
	type ReleaseManifest,
} from '../update-self/signing.ts';
import { UPDATER_VERSION } from '../update-self/version.ts';
import { HOOK_PROTOCOL } from './canary.ts';

function option(name: string): string {
	const index = process.argv.indexOf(name);
	const value = index >= 0 ? process.argv[index + 1] : undefined;
	if (!value) throw new Error(`${name} is required`);
	return value;
}

const version = option('--version').replace(/^v/, '');
const commit = option('--commit');
const repo = option('--repo');
const dir = option('--dir');
const key = process.env.YOAL_RELEASE_SIGNING_KEY;
if (!key) throw new Error('YOAL_RELEASE_SIGNING_KEY is not set; refusing to publish an unsigned release');
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`not a release version: ${version}`);
if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`not a commit sha: ${commit}`);

const artifacts: ReleaseManifest['artifacts'] = {};
const pattern = new RegExp(`^yoal-${version.replace(/\./g, '\\.')}-(linux-[a-z0-9]+)\\.tar\\.gz$`);
for (const file of readdirSync(dir).sort()) {
	const match = pattern.exec(file);
	if (!match) continue;
	const path = join(dir, file);
	artifacts[match[1]!] = { file, sha256: sha256File(path), size: statSync(path).size };
}
if (!Object.keys(artifacts).length) throw new Error(`no yoal-${version}-linux-*.tar.gz in ${dir}`);

// Worker bundles for dashboard node updates (D99): just yoal-agent + yoal-helper per platform.
const nodeArtifacts: NonNullable<ReleaseManifest['nodeArtifacts']> = {};
const nodePattern = new RegExp(`^yoal-node-${version.replace(/\./g, '\\.')}-(linux-[a-z0-9]+)\\.tar\\.gz$`);
for (const file of readdirSync(dir).sort()) {
	const match = nodePattern.exec(file);
	if (!match) continue;
	const path = join(dir, file);
	nodeArtifacts[match[1]!] = { file, sha256: sha256File(path), size: statSync(path).size };
}
const missingNode = Object.keys(artifacts).filter((platform) => !nodeArtifacts[platform]);
if (missingNode.length) throw new Error(`no node bundle for ${missingNode.join(', ')} (yoal-node-${version}-<platform>.tar.gz)`);

// Disk pool daemons (D268): one static `yoal-pool` per platform, its own artifact so the node
// bundle stays exactly two files.
const poolArtifacts: NonNullable<ReleaseManifest['poolArtifacts']> = {};
const poolPattern = new RegExp(`^yoal-pool-${version.replace(/\./g, '\\.')}-(linux-[a-z0-9]+)\\.tar\\.gz$`);
for (const file of readdirSync(dir).sort()) {
	const match = poolPattern.exec(file);
	if (!match) continue;
	const path = join(dir, file);
	poolArtifacts[match[1]!] = { file, sha256: sha256File(path), size: statSync(path).size };
}
const missingPool = Object.keys(artifacts).filter((platform) => !poolArtifacts[platform]);
if (missingPool.length) throw new Error(`no yoal-pool for ${missingPool.join(', ')} (yoal-pool-${version}-<platform>.tar.gz)`);

// Optional slim core tarballs + standalone Caddy/Litestream tarballs so updates skip re-downloading
// ~34 MiB of unchanged Go binaries when the host already holds matching versions.
const coreArtifacts: NonNullable<ReleaseManifest['coreArtifacts']> = {};
const corePattern = new RegExp(`^yoal-core-${version.replace(/\./g, '\\.')}-(linux-[a-z0-9]+)\\.tar\\.gz$`);
for (const file of readdirSync(dir).sort()) {
	const match = corePattern.exec(file);
	if (!match) continue;
	const path = join(dir, file);
	coreArtifacts[match[1]!] = { file, sha256: sha256File(path), size: statSync(path).size };
}

const bundledBinaries: NonNullable<ReleaseManifest['bundledBinaries']> = {};
for (const binary of ['caddy', 'litestream'] as const) {
	const binPattern = new RegExp(`^yoal-${binary}-${version.replace(/\./g, '\\.')}-(linux-[a-z0-9]+)\\.tar\\.gz$`);
	for (const file of readdirSync(dir).sort()) {
		const match = binPattern.exec(file);
		if (!match) continue;
		const platform = match[1]!;
		const shaFile = join(dir, `${file}.binary-sha256`);
		if (!existsSync(shaFile)) continue;
		const binarySha256 = readFileSync(shaFile, 'utf8').trim().toLowerCase();
		if (!/^[0-9a-f]{64}$/.test(binarySha256)) {
			throw new Error(`invalid binary sha256 in ${shaFile}: ${binarySha256}`);
		}
		const path = join(dir, file);
		const entry: BundledBinaries = bundledBinaries[platform] ?? {};
		entry[binary] = { file, sha256: sha256File(path), size: statSync(path).size, binarySha256 };
		bundledBinaries[platform] = entry;
	}
}

const manifest: ReleaseManifest = {
	schema: MANIFEST_SCHEMA,
	version,
	commit,
	repo,
	channel: 'stable',
	createdAt: new Date().toISOString(),
	updaterVersion: UPDATER_VERSION,
	minUpdater: null,
	hookProtocol: HOOK_PROTOCOL,
	artifacts,
	...(Object.keys(coreArtifacts).length ? { coreArtifacts } : {}),
	...(Object.keys(bundledBinaries).length ? { bundledBinaries } : {}),
	nodeArtifacts,
	poolArtifacts,
};
const bytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);
const signature = signManifest(bytes, key);

// The updater on every host trusts only BUILTIN_RELEASE_KEYS (+ /etc/yoal/updater/keys). A key
// mismatch here would publish a release no host accepts; fail the pipeline instead.
const trusted = new Map(Object.entries(BUILTIN_RELEASE_KEYS).map(([id, pem]) => [id, createPublicKey(pem)]));
verifyManifest(bytes, signature, trusted);

writeFileSync(join(dir, 'manifest.json'), bytes);
writeFileSync(join(dir, 'manifest.json.sig'), `${signature}\n`);
console.log(`signed manifest for ${version} (${Object.keys(artifacts).join(', ')}; node bundles ${Object.keys(nodeArtifacts).join(', ')}; yoal-pool ${Object.keys(poolArtifacts).join(', ')})`);
console.log(readFileSync(join(dir, 'manifest.json'), 'utf8'));
