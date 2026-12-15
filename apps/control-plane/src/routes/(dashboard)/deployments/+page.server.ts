import type { DeploymentView } from '@yoal/core';
import { core } from '#lib/server/core.js';
import type { PageServerLoad } from './$types';

/** Recent deployments across the org, optionally narrowed to one project. */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const projects = core.projects.list(principal);
	const filter = url.searchParams.get('project') ?? '';
	const project = filter ? projects.find((candidate) => candidate.slug === filter) : undefined;
	const scoped = project ? [project] : filter ? [] : projects;

	const deployments: DeploymentView[] = core.deployments.listForProjects(
		principal,
		scoped.map((candidate) => candidate.id),
		{ perProject: 50, limit: 150 }
	);

	return {
		projects,
		deployments,
		filter,
		filterMissing: filter.length > 0 && !project
	};
};
