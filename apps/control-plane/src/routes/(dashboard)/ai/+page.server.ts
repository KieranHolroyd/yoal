import { redirect } from '@sveltejs/kit';
import { core } from '#lib/server/core.js';
import { formString } from '../_lib/errors.js';
import { attempt, loadAiFlowInsights, safely } from './_lib/area.server.js';
import { emptyAiFlowInsights } from './_lib/ai.js';
import type { Actions, PageServerLoad } from './$types';

/** Old `/ai?tab=…` links land on the section that replaced the tab. */
const TAB_ROUTES: Record<string, string> = {
	servers: '/ai/servers',
	models: '/ai/models',
	providers: '/ai/providers',
	aliases: '/ai/aliases',
	policies: '/ai/policies',
	jobs: '/ai/automation',
	keys: '/ai/keys',
	usage: '/ai/usage',
	playground: '/ai/playground'
};

/** The AI overview: how to connect, what is running, and the last 30 days (docs/AI.md §12). */
export const load: PageServerLoad = async ({ locals, url, parent }) => {
	const tab = url.searchParams.get('tab');
	if (tab && TAB_ROUTES[tab]) redirect(308, TAB_ROUTES[tab]);

	const principal = locals.principal!;
	const { aiArea } = await parent();
	if (!aiArea.can.read)
		return {
			servers: [],
			shared: [],
			usage: null,
			keyCount: 0,
			enabledModels: 0,
			insights: emptyAiFlowInsights()
		};

	return {
		servers: safely(() => core.ai.listServers(principal), []),
		shared: safely(() => core.ai.gateway.listSharedModels(principal), []),
		usage: safely(() => core.ai.gateway.queryUsage(principal), null),
		keyCount: safely(
			() => core.ai.gateway.listKeys(principal).filter((key) => !key.revokedAt).length,
			0
		),
		enabledModels: safely(
			() => core.ai.listCatalogue(principal).filter((entry) => entry.enabled).length,
			0
		),
		insights: await loadAiFlowInsights(principal, { logLimit: 12 })
	};
};

export const actions: Actions = {
	toggleShared: async ({ request, locals }) => {
		const data = await request.formData();
		const serverId = formString(data, 'serverId');
		const enabled = formString(data, 'enabled') === '1';
		return attempt(() => {
			core.ai.gateway.setSharedOrgEnabled(locals.principal!, { serverId, enabled });
			return enabled
				? 'Shared model turned on for this organisation.'
				: 'Shared model turned off for this organisation.';
		});
	}
};
