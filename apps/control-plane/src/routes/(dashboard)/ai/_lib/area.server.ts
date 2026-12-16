import { fail } from '@sveltejs/kit';
import { aiCatalogue, hasPermission, type AiModelView, type Principal } from '@yoal/contracts';
import {
	cpuLargeModelWarning,
	hardwareExpectation,
	providerExpectation,
	type HardwareModelFacts
} from '@yoal/core';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { failStatus, toFormFailure } from '../../_lib/errors.js';
import { findRoute, type AiCan, type RouteChoice, type RouteChoices } from './ai.js';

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

/** The facts `hardwareExpectation` reads, with the catalogue's measured benchmark when known. */
export function modelFacts(model: AiModelView): HardwareModelFacts {
	const benchmarkNote = model.catalogueId
		? aiCatalogue.find((entry) => entry.id === model.catalogueId)?.benchmarkNote
		: undefined;
	return {
		name: model.name,
		tasks: model.tasks,
		engine: model.engine,
		format: model.format,
		bytes: model.bytes,
		profile: model.profile,
		...(benchmarkNote ? { benchmarkNote } : {})
	};
}

/** Every route name the viewer could put in `model`, grouped for pickers, with hardware (D463). */
export function routeChoices(principal: Principal): RouteChoices {
	const shared = safely(() => core.ai.gateway.listSharedModels(principal), []);
	const servers = safely(() => core.ai.listServers(principal), []);
	const aliases = safely(() => core.ai.providers.listAliases(principal), []);
	const providers = safely(() => core.ai.providers.listProviders(principal), []);
	const models = safely(() => core.ai.listModels(principal), []);
	const byId = new Map(models.map((model) => [model.id, model]));
	const platformByName = new Map(
		models.filter((model) => model.scope === 'platform').map((model) => [model.name, model])
	);

	const withHardware = (
		choice: RouteChoice,
		model: AiModelView | undefined,
		device: { kind: 'cpu' | 'gpu' }
	): RouteChoice => {
		const hardware = hardwareExpectation(model ? modelFacts(model) : null, device);
		const warning = cpuLargeModelWarning(choice.route, hardware);
		return { ...choice, hardware, ...(warning ? { warning } : {}) };
	};

	const out: RouteChoices = {
		// Shared models are CPU servers today (N5); GPU sharing arrives with N6.
		shared: shared
			.filter((item) => item.enabledForOrg)
			.map((item) =>
				withHardware(
					{ route: item.routeName, tasks: item.tasks, note: item.modelName },
					platformByName.get(item.modelName),
					{ kind: 'cpu' }
				)
			),
		servers: servers.map((item) =>
			withHardware(
				{ route: item.name, tasks: item.tasks, note: item.modelName },
				byId.get(item.modelId),
				{ kind: item.device.kind }
			)
		),
		aliases: [],
		providers: providers
			.filter((item) => item.enabled)
			.map((item) => ({
				name: item.name,
				kind: item.kind,
				prefix: `${item.name}/`,
				models: item.models,
				hardware: providerExpectation()
			}))
	};
	// An alias runs where its first target runs; any large-on-CPU target carries its warning.
	out.aliases = aliases.map((item) => {
		const targets = item.targets.map((target) => findRoute(out, target.route));
		const warning = targets.find((target) => target?.warning)?.warning;
		const hardware = targets[0]?.hardware;
		return {
			route: item.name,
			tasks: [] as string[],
			note: item.targets.map((target) => target.route).join(' → '),
			...(hardware ? { hardware } : {}),
			...(warning ? { warning } : {})
		};
	});
	return out;
}

export function areaFacts(principal: Principal) {
	const can = aiCan(principal);
	return {
		enabled: features.AI,
		gatewayBaseUrl: core.ai.gateway.gatewayBaseUrl(),
		can
	};
}
