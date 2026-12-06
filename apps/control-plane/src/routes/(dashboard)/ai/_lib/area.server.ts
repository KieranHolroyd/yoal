import { fail } from '@sveltejs/kit';
import { hasPermission, type Principal } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { failStatus, toFormFailure } from '../../_lib/errors.js';
import type { AiCan } from './ai.js';

/** What the viewer may do anywhere in the AI area (docs/AI.md §11.7). */
export function aiCan(principal: Principal): AiCan {
	return {
		read: hasPermission(principal, 'ai:read'),
		catalogue: core.ctx.platformIam.allows(principal, 'platform:ai'),
		createServer: hasPermission(principal, 'aiServer:create'),
		updateServer: hasPermission(principal, 'aiServer:update'),
		deleteServer: hasPermission(principal, 'aiServer:delete'),
		exposeServer: hasPermission(principal, 'aiServer:expose'),
		keys: hasPermission(principal, 'accessKey:create'),
		providers: hasPermission(principal, 'aiModel:create'),
		policies: hasPermission(principal, 'aiPolicy:update'),
		attachProjects: hasPermission(principal, 'project:update')
	};
}

/** Runs a list read, returning `fallback` when the viewer may not see it. */
export function safely<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

/** Runs a mutation and maps it to the dashboard's `{ success }` toast or a form failure. */
export function attempt(run: () => string | Record<string, unknown>) {
	try {
		const out = run();
		return typeof out === 'string' ? { success: out } : out;
	} catch (error) {
		return fail(failStatus(error), toFormFailure(error));
	}
}

/** Splits a comma or newline separated list. */
export function listField(raw: string): string[] {
	return raw
		.split(/[\n,]/)
		.map((value) => value.trim())
		.filter(Boolean);
}

/** Every route name the viewer could put in `model`, grouped for pickers. */
export function routeChoices(principal: Principal) {
	const shared = safely(() => core.ai.gateway.listSharedModels(principal), []);
	const servers = safely(() => core.ai.listServers(principal), []);
	const aliases = safely(() => core.ai.providers.listAliases(principal), []);
	const providers = safely(() => core.ai.providers.listProviders(principal), []);
	return {
		shared: shared
			.filter((item) => item.enabledForOrg)
			.map((item) => ({ route: item.routeName, tasks: item.tasks, note: item.modelName })),
		servers: servers.map((item) => ({ route: item.name, tasks: item.tasks, note: item.modelName })),
		aliases: aliases.map((item) => ({
			route: item.name,
			tasks: [] as string[],
			note: item.targets.map((target) => target.route).join(' → ')
		})),
		providers: providers
			.filter((item) => item.enabled)
			.map((item) => ({
				name: item.name,
				kind: item.kind,
				prefix: `${item.name}/`,
				models: item.models
			}))
	};
}

export function areaFacts(principal: Principal) {
	const can = aiCan(principal);
	return {
		enabled: features.AI,
		gatewayBaseUrl: core.ai.gateway.gatewayBaseUrl(),
		can
	};
}
