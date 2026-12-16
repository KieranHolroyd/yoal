/**
 * Where a bare `/docs` goes (D322): the docs home, with the query string kept, so a link such as
 * `/docs?q=install` opens the home page with that search already in the box.
 */
export function docsHomeTarget(homePath: string, search: string): string {
	if (!search || search === '?') return homePath;
	return `${homePath}${search.startsWith('?') ? search : `?${search}`}`;
}

/** The search a docs page should start with, from its `?q=`. */
export function initialDocsQuery(params: Pick<URLSearchParams, 'get'>): string {
	return (params.get('q') ?? '').trim().slice(0, 200);
}
