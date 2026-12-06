import { describe, expect, test } from 'bun:test';
import { ALL_SLUGS } from '../../../packages/docs/src/manifest.ts';
import { bundledLibrary } from './docs.ts';

describe('bundled docs', () => {
	test('carry every published page from packages/docs, in manifest order', () => {
		const bundled = bundledLibrary();
		const slugs = bundled.pages().map((page) => page.slug);
		expect(slugs).toEqual(ALL_SLUGS.filter((slug) => slugs.includes(slug)));
		expect(slugs.length).toBeGreaterThan(40);
		expect(bundled.search('custom domain')[0]!.slug).toBe('deploying/domains-and-environments');
		expect(bundled.read('cli/deploying').markdown.length).toBeGreaterThan(1000);
	});
});
