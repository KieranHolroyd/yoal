import * as z from 'zod';
import { run, type McpToolContext } from './registry';

/** Documentation search and reading. */
export function registerDocsTools({ tool }: McpToolContext): void {
	// --- documentation ------------------------------------------------------
	// The docs ship inside each build, so these always describe the running version. Imported
	// lazily: the module inlines the Markdown through Vite, which plain `bun test` runs lack.
	const docsDb = async () => (await import('../docs')).docsDatabase;

	tool(
		'search_docs',
		{
			title: 'Search Yoal docs',
			description:
				'Full-text search over the Yoal documentation for this platform version: how-to guides, concepts, CLI, REST and MCP reference, self-hosting and troubleshooting runbooks. Returns ranked sections with links and excerpts; read one in full with read_docs. Use it for "how do I…", "what does … mean" and "why does … happen" questions before guessing.',
			inputSchema: z.object({
				query: z.string().min(1).max(200).describe('What to look for, in plain words'),
				limit: z.number().int().min(1).max(20).optional().describe('Results to return (default 8)'),
				section: z
					.string()
					.max(60)
					.optional()
					.describe('Only search one docs section by title, e.g. "Self-hosting" or "Data services"'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
		},
		async ({ query, limit, section }) =>
			run(async () => {
				const db = await docsDb();
				const results = await db.search(query, { limit, section });
				const { version } = await db.info();
				return {
					version,
					results,
					hint: results.length
						? 'Call read_docs with a result\'s slug (and anchor) for the full text.'
						: 'No matches. Try fewer or different words, or call read_docs without a slug for the table of contents.',
				};
			}),
	);

	tool(
		'read_docs',
		{
			title: 'Read Yoal docs',
			description:
				'Read a Yoal documentation page as Markdown, or just one section of it (pass the anchor from search_docs). Without a slug, returns the table of contents and index details.',
			inputSchema: z.object({
				slug: z
					.string()
					.max(120)
					.optional()
					.describe('Page slug, e.g. "deploying/static-sites"; omit for the table of contents'),
				anchor: z.string().max(120).optional().describe('Section anchor on that page, e.g. "promote-and-roll-back"'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
		},
		async ({ slug, anchor }) =>
			run(async () => {
				const db = await docsDb();
				if (!slug) return { ...(await db.info()), sections: db.outline() };
				const page = await db.read(slug, anchor);
				if (!page) {
					throw new Error(
						anchor
							? `No section "${anchor}" on docs page "${slug}". Call read_docs with just the slug to list its sections.`
							: `No docs page "${slug}". Call read_docs without a slug for the table of contents, or search_docs.`,
					);
				}
				return page;
			}),
	);
}
