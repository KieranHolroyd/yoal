import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { kubernetesAreaVisible } from '#lib/server/kubernetes.js';
import type { PaletteResource, PaletteResources } from '../../_lib/nav/palette-index.js';
import type { RequestHandler } from './$types';

/** Per kind, so one long list (a thousand buckets) cannot crowd out the others. */
const PER_KIND = 200;

const segment = (value: string) => encodeURIComponent(value);

/**
 * The names the command palette can jump to (D317), fetched when it first opens.
 *
 * Each kind comes from the same core list call as its list page, so the principal's permissions
 * decide what is here: a kind the caller may not list is left out, and so is one whose feature is
 * off. Database reads only, and nothing but a name, a kind and an address leaves the server.
 */
export const GET: RequestHandler = ({ locals }) => {
	const principal = locals.principal;
	if (!principal) return Response.json({ message: 'Unauthorized' }, { status: 401 });

	const resources: PaletteResource[] = [];
	let truncated = false;
	/** A list the caller may not read throws; the palette just has nothing of that kind. */
	const add = (list: () => PaletteResource[]) => {
		let rows: PaletteResource[];
		try {
			rows = list();
		} catch {
			return;
		}
		// A list can hold two kinds (storage and its buckets); each is capped on its own.
		const kept = new Map<string, number>();
		for (const row of rows) {
			const count = kept.get(row.kind) ?? 0;
			if (count >= PER_KIND) {
				truncated = true;
				continue;
			}
			kept.set(row.kind, count + 1);
			resources.push(row);
		}
	};

	add(() =>
		core.projects
			.list(principal)
			// Functions are projects underneath (D110); they are hidden with their feature.
			.filter((project) => project.runtime !== 'function' || features.FUNCTIONS)
			.map((project) => {
				const isFunction = project.runtime === 'function';
				return {
					kind: isFunction ? ('function' as const) : ('project' as const),
					name: project.name,
					href: `/${isFunction ? 'functions' : 'projects'}/${segment(project.slug)}`,
					...(project.slug === project.name ? {} : { detail: project.slug })
				};
			})
	);
	add(() =>
		core.databases.list(principal).map((database) => ({
			kind: 'database' as const,
			name: database.name,
			href: `/databases/${segment(database.name)}`,
			detail: database.engineLabel
		}))
	);
	add(() =>
		core.storage.list(principal).flatMap((storage) => [
			{
				kind: 'storage' as const,
				name: storage.name,
				href: `/storage/${segment(storage.name)}`
			},
			...storage.buckets
				.filter((bucket) => bucket.state === 'ready')
				.map((bucket) => ({
					kind: 'bucket' as const,
					name: bucket.name,
					href: `/storage/${segment(storage.name)}/objects?bucket=${segment(bucket.name)}`,
					detail: storage.name
				}))
		])
	);
	if (features.BROKERS)
		add(() =>
			core.brokers.list(principal).map((broker) => ({
				kind: 'queue' as const,
				name: broker.name,
				href: `/brokers/${segment(broker.name)}`,
				detail: broker.engineLabel
			}))
		);
	// The same test as the sidebar entry: the feature is on and there is something to show.
	if (kubernetesAreaVisible(principal, features.KUBERNETES))
		add(() =>
			core.kubernetes.list(principal).map((cluster) => ({
				kind: 'cluster' as const,
				name: cluster.name,
				href: `/kubernetes/${segment(cluster.name)}`,
				detail: `Kubernetes ${cluster.displayVersion}`
			}))
		);
	// Nodes have no page of their own: each opens the Nodes list.
	add(() =>
		core.nodes.list(principal).map((node) => ({
			kind: 'node' as const,
			name: node.name,
			href: '/nodes',
			...(node.roles.length > 0 ? { detail: node.roles.join(', ') } : {})
		}))
	);

	return Response.json({ resources, truncated } satisfies PaletteResources, {
		headers: { 'cache-control': 'no-store' }
	});
};
