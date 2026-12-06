import { expect, test } from 'bun:test';
import { readContent } from './disk.ts';
import { createLibrary } from './library.ts';

const library = createLibrary(readContent(), { href: (slug) => `/${slug}` });

test('every manifest page exists, has frontmatter, and links only to real pages', async () => {
	expect(await library.problems()).toEqual([]);
});
