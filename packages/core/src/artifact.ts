import { unzipSync } from 'fflate';
import { promisify } from 'node:util';
import {
	constants as zlibConstants,
	brotliCompress,
	crc32 as zlibCrc32,
	deflateRaw,
	gzip,
} from 'node:zlib';
import { limits } from '@yoal/contracts';
import { ValidationError } from './errors.ts';
import { sha256Hex } from './util.ts';

export interface FileEntry {
	path: string;
	data: Uint8Array;
	/**
	 * The upload marked it executable (a Unix mode with any execute bit, D324). The release zip
	 * then carries mode 0755 and the node extracts it runnable, so a process app can ship a binary.
	 */
	executable?: boolean;
}

export interface ManifestFile {
	path: string;
	size: number;
	sha256: string;
	precompressed: boolean;
	/** Only present when true, so a release without executables hashes exactly as before (D324). */
	executable?: true;
}

export interface ReleaseArtifact {
	zip: Uint8Array;
	sha256: string;
	sizeBytes: number;
	fileCount: number;
	manifest: ManifestFile[];
	precompressed: boolean;
}

const TEXT_EXTENSIONS = new Set([
	'.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.json', '.map', '.svg',
	'.txt', '.xml', '.webmanifest', '.md', '.csv', '.wasm',
]);
const MAX_PRECOMPRESS_FILE = 5 * 1024 * 1024;
const MAX_PRECOMPRESS_TOTAL = 100 * 1024 * 1024;
/** Formats that are already compressed; deflating them again only burns CPU. */
const STORED_EXTENSIONS = new Set([
	'.br', '.gz', '.zip', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
	'.woff', '.woff2', '.mp4', '.webm', '.mp3', '.ogg', '.pdf',
]);
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const deflateRawAsync = promisify(deflateRaw);
const COMPRESS_CONCURRENCY = 16;

function fastCrc32(data: Uint8Array): number {
	return (typeof Bun !== 'undefined' ? Bun.hash.crc32(data) : zlibCrc32(data)) >>> 0;
}

/**
 * Extract the raw deflate stream from a standard RFC 1952 gzip buffer (`FLG === 0`, 10-byte header
 * + 8-byte trailer), avoiding a duplicate deflate pass for files we already gzipped.
 */
function rawDeflateFromGzip(gz: Uint8Array): Uint8Array | null {
	if (gz.byteLength >= 18 && gz[0] === 0x1f && gz[1] === 0x8b && gz[2] === 0x08 && gz[3] === 0) {
		return gz.subarray(10, gz.byteLength - 8);
	}
	return null;
}

interface PreparedZipRecord {
	name: Buffer;
	method: number;
	crc: number;
	compressedSize: number;
	uncompressedSize: number;
	payload: Buffer;
	offset: number;
	executable: boolean;
}

/**
 * Assemble a standard ZIP archive using native async `deflateRaw` (libuv threadpool) + hardware
 * SIMD CRC32 so building a large release never blocks the control-plane event loop.
 */
async function buildZipAsync(
	items: ReadonlyArray<{
		path: string;
		data: Uint8Array;
		rawDeflate?: Uint8Array | null;
		store?: boolean;
		executable?: boolean;
	}>,
): Promise<Uint8Array> {
	const results = new Array<PreparedZipRecord>(items.length);
	let next = 0;
	const workers = Math.min(COMPRESS_CONCURRENCY, items.length);
	await Promise.all(
		Array.from({ length: workers }, async () => {
			while (true) {
				const i = next++;
				if (i >= items.length) break;
				const item = items[i]!;
				const data = Buffer.from(item.data.buffer, item.data.byteOffset, item.data.byteLength);
				const crc = fastCrc32(data);
				let method = 0;
				let payload = data;
				if (!item.store && data.byteLength > 0) {
					const deflated = item.rawDeflate
						? Buffer.from(item.rawDeflate.buffer, item.rawDeflate.byteOffset, item.rawDeflate.byteLength)
						: await deflateRawAsync(data, { level: 6 });
					if (deflated.byteLength < data.byteLength) {
						method = 8;
						payload = deflated;
					}
				}
				results[i] = {
					name: Buffer.from(item.path, 'utf8'),
					method,
					crc,
					compressedSize: payload.byteLength,
					uncompressedSize: data.byteLength,
					payload,
					offset: 0,
					executable: item.executable === true,
				};
			}
		}),
	);

	let totalSize = 22; // EOCD
	for (const r of results) totalSize += 30 + r.name.byteLength + r.compressedSize + 46 + r.name.byteLength;
	const out = Buffer.allocUnsafe(totalSize);
	let pos = 0;

	for (const r of results) {
		r.offset = pos;
		out.writeUInt32LE(0x04034b50, pos);
		out.writeUInt16LE(20, pos + 4);
		out.writeUInt16LE(0x0800, pos + 6); // UTF-8 filename
		out.writeUInt16LE(r.method, pos + 8);
		out.writeUInt16LE(0, pos + 10); // mod time
		out.writeUInt16LE(0x0021, pos + 12); // mod date (1980-01-01)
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
	for (const r of results) {
		out.writeUInt32LE(0x02014b50, pos);
		out.writeUInt16LE(0x0314, pos + 4); // Unix, version 2.0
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
		out.writeUInt32LE(((r.executable ? 0o100755 : 0o100644) << 16) >>> 0, pos + 38);
		out.writeUInt32LE(r.offset, pos + 42);
		pos += 46;
		r.name.copy(out, pos);
		pos += r.name.byteLength;
	}

	const centralSize = pos - centralOffset;
	out.writeUInt32LE(0x06054b50, pos);
	out.writeUInt16LE(0, pos + 4);
	out.writeUInt16LE(0, pos + 6);
	out.writeUInt16LE(results.length, pos + 8);
	out.writeUInt16LE(results.length, pos + 10);
	out.writeUInt32LE(centralSize, pos + 12);
	out.writeUInt32LE(centralOffset, pos + 16);
	out.writeUInt16LE(0, pos + 20);

	return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** Reject traversal, absolute paths, NULs and duplicates before anything touches disk. */
export function normalizePath(path: string): string {
	const normalized = path.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+/g, '/');
	if (!normalized || normalized === '.' || normalized.startsWith('/'))
		throw new ValidationError(`Invalid file path "${path}".`);
	if (normalized.split('/').some((part) => part === '..' || part === ''))
		throw new ValidationError(`Invalid file path "${path}".`);
	if (normalized.includes('\0') || normalized.length > 1024)
		throw new ValidationError(`Invalid file path "${path}".`);
	return normalized;
}

export function validateEntries(entries: FileEntry[], maxBytes = limits.artifactBytes): number {
	if (entries.length === 0) throw new ValidationError('No files to deploy.');
	if (entries.length > limits.files)
		throw new ValidationError(`Too many files (${entries.length}); the limit is ${limits.files}.`);
	const seen = new Set<string>();
	let total = 0;
	for (const entry of entries) {
		if (seen.has(entry.path)) throw new ValidationError(`Duplicate file "${entry.path}".`);
		seen.add(entry.path);
		if (entry.data.byteLength > limits.fileBytes)
			throw new ValidationError(
				`"${entry.path}" is ${entry.data.byteLength} bytes; the per-file limit is ${limits.fileBytes}.`,
			);
		total += entry.data.byteLength;
	}
	if (total > maxBytes)
		throw new ValidationError(`Artifact is ${total} bytes; the limit is ${maxBytes}.`);
	return total;
}

export function entriesFromFiles(files: Array<{ path: string; data: Uint8Array }>): FileEntry[] {
	const entries = files.map((file) => ({ path: normalizePath(file.path), data: file.data }));
	// Drop OS metadata that would otherwise be served.
	return entries.filter((entry) => !entry.path.split('/').some((part) => part === '.DS_Store'));
}

export function entriesFromZip(zip: Uint8Array): FileEntry[] {
	if (zip.byteLength > limits.artifactBytes)
		throw new ValidationError(`Archive is ${zip.byteLength} bytes; the limit is ${limits.artifactBytes}.`);
	// Enforce the limits on the declared (central directory) sizes *before* inflating anything, so a
	// small zip bomb can't expand into gigabytes in memory. fflate inflates into a buffer of exactly
	// `originalSize`, so an entry that lies about its size can't grow past it either.
	let rejection: ValidationError | undefined;
	let count = 0;
	let total = 0;
	let unzipped: Record<string, Uint8Array>;
	try {
		unzipped = unzipSync(zip, {
			filter: (file) => {
				if (rejection) return false;
				if (file.name.endsWith('/') || file.name.split('/').some((p) => p === '.DS_Store')) return false;
				count++;
				total += file.originalSize;
				if (file.originalSize > limits.fileBytes)
					rejection = new ValidationError(
						`"${file.name}" is ${file.originalSize} bytes; the per-file limit is ${limits.fileBytes}.`,
					);
				else if (count > limits.files)
					rejection = new ValidationError(`Too many files (more than ${limits.files}); the limit is ${limits.files}.`);
				else if (total > limits.artifactBytes)
					rejection = new ValidationError(
						`Archive expands to more than ${limits.artifactBytes} bytes; the limit is ${limits.artifactBytes}.`,
					);
				return !rejection;
			},
		});
	} catch {
		throw rejection ?? new ValidationError('Upload is not a valid zip archive.');
	}
	if (rejection) throw rejection;
	const executables = zipExecutableNames(zip);
	const entries = Object.entries(unzipped).map(([path, data]) => ({
		path: normalizePath(path),
		data,
		...(executables.has(path) ? { executable: true } : {}),
	}));
	if (entries.length === 0) throw new ValidationError('The archive contains no files.');
	return entries;
}

/**
 * Names of the archive's regular files that a Unix zipper marked executable (D324). fflate does not
 * expose the external attributes, so read them from the central directory: an entry made on Unix
 * (version-made-by host 3) keeps its `st_mode` in the high 16 bits. Anything unexpected yields no
 * names; fflate has already rejected a malformed archive.
 */
export function zipExecutableNames(zip: Uint8Array): Set<string> {
	const names = new Set<string>();
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	// The end-of-central-directory record is the last 22 bytes plus a comment of up to 64 KiB.
	let eocd = -1;
	for (let at = zip.byteLength - 22; at >= Math.max(0, zip.byteLength - 22 - 0xffff); at--) {
		if (view.getUint32(at, true) === 0x06054b50) {
			eocd = at;
			break;
		}
	}
	if (eocd < 0) return names;
	const count = view.getUint16(eocd + 10, true);
	let cursor = view.getUint32(eocd + 16, true);
	const decoder = new TextDecoder();
	for (let i = 0; i < count; i++) {
		if (cursor + 46 > zip.byteLength || view.getUint32(cursor, true) !== 0x02014b50) break;
		const madeBy = view.getUint16(cursor + 4, true) >> 8;
		const nameLength = view.getUint16(cursor + 28, true);
		const extraLength = view.getUint16(cursor + 30, true);
		const commentLength = view.getUint16(cursor + 32, true);
		const mode = (view.getUint32(cursor + 38, true) >>> 16) & 0xffff;
		if (madeBy === 3 && (mode & 0o170000) === 0o100000 && (mode & 0o111) !== 0) {
			names.add(decoder.decode(zip.subarray(cursor + 46, cursor + 46 + nameLength)));
		}
		cursor += 46 + nameLength + extraLength + commentLength;
	}
	return names;
}

/**
 * Build a content-addressed release: hash each file, hash the canonical manifest (zips are not
 * deterministic), optionally precompress text assets so Caddy can serve `.br`/`.gz` directly.
 *
 * Compression uses the async zlib APIs (libuv threadpool), so a large finalize doesn't block the
 * event loop that also serves the dashboard, MCP and agent long-polls (DESIGN §4). Already-compressed
 * files are stored rather than deflated again.
 */
export async function buildArtifact(
	inputEntries: FileEntry[],
	options: { precompress?: boolean; maxBytes?: number } = {},
): Promise<ReleaseArtifact> {
	const entries = [...inputEntries].sort((a, b) => a.path.localeCompare(b.path));
	const sizeBytes = validateEntries(entries, options.maxBytes ?? limits.artifactBytes);

	// Decide deterministically (in sorted order) which entries qualify for the precompression budget,
	// then run brotli + gzip concurrently across the libuv threadpool instead of one file at a time.
	let precompressBudget = MAX_PRECOMPRESS_TOTAL;
	let totalCompressed = 0;
	const shouldPrecompress = new Array<boolean>(entries.length);
	const precompressIndices: number[] = [];

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		const extension = extensionOf(entry.path);
		const eligible =
			options.precompress !== false &&
			Boolean(extension) &&
			TEXT_EXTENSIONS.has(extension) &&
			entry.data.byteLength <= MAX_PRECOMPRESS_FILE &&
			entry.data.byteLength <= precompressBudget &&
			!entry.path.endsWith('.br') &&
			!entry.path.endsWith('.gz');
		shouldPrecompress[i] = eligible;
		if (eligible) {
			precompressBudget -= entry.data.byteLength;
			totalCompressed += entry.data.byteLength;
			precompressIndices.push(i);
		}
	}

	const brByIndex = new Array<Uint8Array | undefined>(entries.length);
	const gzByIndex = new Array<Uint8Array | undefined>(entries.length);

	if (precompressIndices.length > 0) {
		let next = 0;
		const workers = Math.min(COMPRESS_CONCURRENCY, precompressIndices.length);
		await Promise.all(
			Array.from({ length: workers }, async () => {
				while (true) {
					const pos = next++;
					if (pos >= precompressIndices.length) break;
					const idx = precompressIndices[pos]!;
					const data = entries[idx]!.data;
					const [br, gz] = await Promise.all([
						brotliAsync(data, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } }),
						gzipAsync(data, { level: 6 }),
					]);
					brByIndex[idx] = new Uint8Array(br.buffer, br.byteOffset, br.byteLength);
					gzByIndex[idx] = new Uint8Array(gz.buffer, gz.byteOffset, gz.byteLength);
				}
			}),
		);
	}

	const manifest: ManifestFile[] = new Array(entries.length);
	const zipItems: Array<{
		path: string;
		data: Uint8Array;
		rawDeflate?: Uint8Array | null;
		store?: boolean;
		executable?: boolean;
	}> = [];

	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i]!;
		const br = brByIndex[i];
		const gz = gzByIndex[i];
		manifest[i] = {
			path: entry.path,
			size: entry.data.byteLength,
			sha256: sha256Hex(entry.data),
			precompressed: br !== undefined,
			...(entry.executable ? { executable: true as const } : {}),
		};
		zipItems.push({
			path: entry.path,
			data: entry.data,
			rawDeflate: gz ? rawDeflateFromGzip(gz) : null,
			store: STORED_EXTENSIONS.has(extensionOf(entry.path).toLowerCase()),
			executable: entry.executable === true,
		});
		if (br) zipItems.push({ path: `${entry.path}.br`, data: br, store: true });
		if (gz) zipItems.push({ path: `${entry.path}.gz`, data: gz, store: true });
	}

	const sha256 = sha256Hex(JSON.stringify(manifest));
	const zip = await buildZipAsync(zipItems);

	return {
		zip,
		sha256,
		sizeBytes,
		fileCount: entries.length,
		manifest,
		precompressed: precompressIndices.length > 0 && totalCompressed > 0,
	};
}

function extensionOf(path: string): string {
	const slash = path.lastIndexOf('/');
	const dot = path.lastIndexOf('.');
	return dot > slash ? path.slice(dot) : '';
}

export function parseManifest(json: string): ManifestFile[] {
	try {
		const parsed = JSON.parse(json) as ManifestFile[];
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

/** The file map used by site-config parsing (only the canonical entries, not precompressed twins). */
export function entryMap(entries: FileEntry[]): Map<string, Uint8Array> {
	return new Map(entries.map((entry) => [entry.path, entry.data]));
}
