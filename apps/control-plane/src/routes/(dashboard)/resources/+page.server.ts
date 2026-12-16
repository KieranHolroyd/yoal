import type { ResourceHistory } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { parseTrafficRange, trafficRangeHref, trafficRanges } from '#lib/server/traffic-range.js';
import { summariseResources, type ResourceSummary } from '../overview/resources.js';
import { navHints } from '../settings/_lib/hints.server.js';
import { isDeniedError } from './denied.js';
import type { PageServerLoad } from './$types';

const MINUTE_MS = 60_000;

/**
 * Server resources over time (D518): live figures from the last heartbeats, then CPU, memory,
 * load and disk history for the fleet or one node. Platform admins only, like the node list.
 */
export const load: PageServerLoad = ({ locals, url, depends }) => {
	depends('yoal:resources');
	const principal = locals.principal!;
	const hints = navHints(principal);
	const now = Date.now();
	// History is written as heartbeats land, so the range runs to the current minute.
	const range = parseTrafficRange(url.searchParams.get('range'), now, 0);
	const requested = url.searchParams.get('node');
	const rangeLinks = Object.fromEntries(
		trafficRanges.map((item) => [item.key, trafficRangeHref(url, item.key)])
	);
	let live: ResourceSummary;
	let history: ResourceHistory;
	try {
		const nodes = core.nodes.list(principal);
		const node = requested && nodes.some((item) => item.id === requested) ? requested : null;
		// The live figures follow the filter: one node's own, or the whole fleet's.
		live = summariseResources(node ? nodes.filter((item) => item.id === node) : nodes, now);
		history = core.nodeResources.history(principal, {
			from: Date.parse(range.from),
			to: Date.parse(range.to) + MINUTE_MS,
			interval: range.interval,
			...(node ? { nodeIds: [node] } : {})
		});
		const nodeOptions = [...nodes]
			.sort((a, b) => a.name.localeCompare(b.name))
			.map((item) => ({ id: item.id, name: item.name, href: nodeHref(url, item.id) }));
		return {
			hints,
			denied: false as const,
			live,
			history,
			node,
			range,
			ranges: trafficRanges,
			rangeLinks,
			allNodesHref: nodeHref(url, null),
			nodeOptions
		};
	} catch (error) {
		// Only a refused permission means "not allowed"; anything else is a real fault and surfaces.
		if (!isDeniedError(error)) throw error;
		return { hints, denied: true as const };
	}
};

function nodeHref(url: URL, node: string | null): string {
	const next = new URL(url);
	if (node) next.searchParams.set('node', node);
	else next.searchParams.delete('node');
	return `${next.pathname}${next.search}`;
}
