import { readFile, readdir, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { crc32 as zlibCrc32, deflateRaw } from 'node:zlib';
import { limits } from '@yoal/contracts/model';
import { BuildValidationError } from './command.ts';

const deflateRawAsync = promisify(deflateRaw);
const ZIP_CONCURRENCY = 16;

/** Formats that are already compressed; deflating them again only burns CPU. */
const STORED_EXTENSIONS = new Set([
	'.br', '.gz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
	'.woff', '.woff2', '.mp4', '.webm', '.mp3', '.ogg', '.pdf',
]);

function extensionOf(path: string): string {
	const slash = path.lastIndexOf('/');
	const dot = path.lastIndexOf('.');
	return dot > slash ? path.slice(dot).toLowerCase() : '';
}

function fastCrc32(data: Uint8Array): number {
	return (typeof Bun !== 'undefined' ? Bun.hash.crc32(data) : zlibCrc32(data)) >>> 0;
}

export interface ZipDirectoryOptions {
	/** Uncompressed size cap for the whole artifact. */
	maxBytes?: number;
	/** Per-file uncompressed size cap. */
	maxFileBytes?: number;
	maxFiles?: number;
	/** Absolute paths (files or directories) to leave out. */
	exclude?: readonly string[];
}

/** Directory names never shipped from a build: git metadata can hold history and credentials. */
const EXCLUDED_DIRECTORY_NAMES = new Set(['.git']);

export interface ZippedDirectory {
	zip: Uint8Array;
	fileCount: number;
	sizeBytes: number;
}

/**
 * Zip an output directory for the control plane. Traversal cannot occur (paths are derived from
 * the directory walk), symlinks are skipped, and the same limits the server enforces are checked
 * before the upload so a huge build fails on the Builder instead of after a long transfer.
 */
export async function zipDirectory(root: string, options: ZipDirectoryOptions = {}): Promise<ZippedDirectory> {
	const maxBytes = options.maxBytes ?? limits.artifactBytes;
	const maxFileBytes = options.maxFileBytes ?? limits.fileBytes;
	const maxFiles = options.maxFiles ?? limits.files;
	const rootStat = await stat(root).catch(() => null);
	if (!rootStat?.isDirectory()) throw new BuildValidationError(`outputDir "${root}" is not a directory`);

	const excluded = new Set(options.exclude ?? []);
	const collected: Array<{ full: string; relPath: string }> = [];

	async function walk(directory: string): Promise<void> {
		const entries = await readdir(directory, { withFileTypes: true });
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (entry.name === '.DS_Store') continue;
			const full = join(directory, entry.name);
			if (excluded.has(full)) continue;
			// Never follow a symlink: an output directory must not reach outside itself.
			if (entry.isSymbolicLink()) continue;
			if (entry.isDirectory()) {
				if (EXCLUDED_DIRECTORY_NAMES.has(entry.name)) continue;
				await walk(full);
				continue;
			}
			if (!entry.isFile()) continue;
			collected.push({ full, relPath: relative(root, full).split(sep).join('/') });
			if (collected.length > maxFiles)
				throw new BuildValidationError(`outputDir has more than ${maxFiles} files`);
		}
	}

	await walk(root);
	if (collected.length === 0) throw new BuildValidationError('outputDir contains no files');

	interface PreparedEntry {
		name: Buffer;
		method: number;
		crc: number;
		compressedSize: number;
		uncompressedSize: number;
		payload: Buffer;
		offset: number;
	}

	const prepared = new Array<PreparedEntry>(collected.length);
	let sizeBytes = 0;
	let next = 0;
	let firstError: unknown = null;
	const workers = Math.min(ZIP_CONCURRENCY, collected.length);

	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (!firstError) {
				const i = next++;
				if (i >= collected.length) break;
				const item = collected[i]!;
				try {
					const data = await readFile(item.full);
					if (data.byteLength > maxFileBytes)
						throw new BuildValidationError(`"${item.relPath}" is larger than ${maxFileBytes} bytes`);
					sizeBytes += data.byteLength;
					if (sizeBytes > maxBytes)
						throw new BuildValidationError(`outputDir is larger than ${maxBytes} bytes`);

					const crc = fastCrc32(data);
					let method = 0;
					let payload = data;
					if (data.byteLength > 0 && !STORED_EXTENSIONS.has(extensionOf(item.relPath))) {
						const deflated = await deflateRawAsync(data, { level: 6 });
						if (deflated.byteLength < data.byteLength) {
							method = 8;
							payload = deflated;
						}
					}
					prepared[i] = {
						name: Buffer.from(item.relPath, 'utf8'),
						method,
						crc,
						compressedSize: payload.byteLength,
						uncompressedSize: data.byteLength,
						payload,
						offset: 0,
					};
				} catch (error) {
					firstError ??= error;
				}
			}
		}),
	);

	if (firstError) throw firstError;

	let totalSize = 22;
	for (const r of prepared) totalSize += 30 + r.name.byteLength + r.compressedSize + 46 + r.name.byteLength;
	if (totalSize > maxBytes) throw new BuildValidationError(`zip is larger than ${maxBytes} bytes`);

	const out = Buffer.allocUnsafe(totalSize);
	let pos = 0;
	for (const r of prepared) {
		r.offset = pos;
		out.writeUInt32LE(0x04034b50, pos);
		out.writeUInt16LE(20, pos + 4);
		out.writeUInt16LE(0x0800, pos + 6);
		out.writeUInt16LE(r.method, pos + 8);
		out.writeUInt16LE(0, pos + 10);
		out.writeUInt16LE(0x0021, pos + 12);
		out.writeUInt32LE(r.crc, pos + 14);
		out.writeUInt32LE(r.compressedSize, pos + 18);
		out.writeUInt32LE(r.uncompressedSize, pos + 22);
		out.writeUInt16LE(r.name.byteLength, pos + 26);
		out.writeUInt16LE(0, pos + 28);
		pos += 30;
		r.name.copy(out, pos);
		pos += r.name.byteLength;
		r.payload.copy(out, pos);
		pos += r.compressedSize;
	}

	const centralOffset = pos;
	for (const r of prepared) {
		out.writeUInt32LE(0x02014b50, pos);
		out.writeUInt16LE(0x0314, pos + 4);
		out.writeUInt16LE(20, pos + 6);
		out.writeUInt16LE(0x0800, pos + 8);
		out.writeUInt16LE(r.method, pos + 10);
		out.writeUInt16LE(0, pos + 12);
		out.writeUInt16LE(0x0021, pos + 14);
		out.writeUInt32LE(r.crc, pos + 16);
		out.writeUInt32LE(r.compressedSize, pos + 20);
		out.writeUInt32LE(r.uncompressedSize, pos + 24);
		out.writeUInt16LE(r.name.byteLength, pos + 28);
		out.writeUInt16LE(0, pos + 30);
		out.writeUInt16LE(0, pos + 32);
		out.writeUInt16LE(0, pos + 34);
		out.writeUInt16LE(0, pos + 36);
		out.writeUInt32LE((0o100644 << 16) >>> 0, pos + 38);
		out.writeUInt32LE(r.offset, pos + 42);
		pos += 46;
		r.name.copy(out, pos);
		pos += r.name.byteLength;
	}

	const centralSize = pos - centralOffset;
	out.writeUInt32LE(0x06054b50, pos);
	out.writeUInt16LE(0, pos + 4);
	out.writeUInt16LE(0, pos + 6);
	out.writeUInt16LE(prepared.length, pos + 8);
	out.writeUInt16LE(prepared.length, pos + 10);
	out.writeUInt32LE(centralSize, pos + 12);
	out.writeUInt32LE(centralOffset, pos + 16);
	out.writeUInt16LE(0, pos + 20);

	return { zip: new Uint8Array(out.buffer, out.byteOffset, out.byteLength), fileCount: collected.length, sizeBytes };
}
