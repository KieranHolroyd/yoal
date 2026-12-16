import { redirect } from '@sveltejs/kit';
import { resolve } from '$app/paths';
import { docs } from '#lib/server/docs.js';
import { docsHomeTarget } from './_lib/home-redirect.js';
import type { PageServerLoad } from './$types';

/** A bare `/docs` opens the introduction, keeping `?q=` so the search box starts filled (D322). */
export const load: PageServerLoad = ({ url }) => {
	redirect(307, docsHomeTarget(resolve('/(dashboard)/docs/[...slug]', { slug: docs.home }), url.search));
};
