/**
 * docs/README.md indexes every docs/*.md file (D494). This keeps the index honest: a new doc must
 * get a line, and a removed or moved doc must lose its line.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const DOCS = join(import.meta.dir, '..', 'docs');

describe('docs/README.md', () => {
	const index = readFileSync(join(DOCS, 'README.md'), 'utf8');
	const files = readdirSync(DOCS).filter((name) => name.endsWith('.md') && name !== 'README.md');
	const linked = [...index.matchAll(/\]\(\.\/([A-Z0-9-]+\.md)\)/g)].map((match) => match[1]!);

	test('lists every docs/*.md file with a status', () => {
		const rows = new Map(
			[...index.matchAll(/^\| \[([A-Z0-9-]+\.md)\]\(\.\/\1\) \| (current|shipped|historical) \|/gm)].map((match) => [
				match[1]!,
				match[2]!,
			]),
		);
		expect(files.filter((name) => !rows.has(name))).toEqual([]);
	});

	test('links only files that exist', () => {
		expect(linked.filter((name) => !files.includes(name))).toEqual([]);
	});
});
