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
import {
	findRoute,
	type AiCan,
	type AiFlowInsights,
	type AiFlowLogEntry,
	type AiRouteStatus,
	type RouteChoice,
	type RouteChoices
} from './ai.js';

export type { AiFlowInsights, AiFlowLogEntry, AiRouteStatus };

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

/**
 * The server and shared-model lists that the route pickers and the flow insights both read. A page
 * that needs both reads them once and passes them to each (O077).
 */
export interface AiRouteSources {
	servers: ReturnType<typeof core.ai.listServers>;
	shared: ReturnType<typeof core.ai.gateway.listSharedModels>;
}

export function readRouteSources(principal: Principal): AiRouteSources {
	return {
		servers: safely(() => core.ai.listServers(principal), []),
		shared: safely(() => core.ai.gateway.listSharedModels(principal), [])
	};
}

/** Every route name the viewer could put in `model`, grouped for pickers, with hardware (D463). */
export function routeChoices(
	principal: Principal,
	sources: AiRouteSources = readRouteSources(principal)
): RouteChoices {
	const { shared, servers } = sources;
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

/**
 * Snapshot of AI data flows for the Overview, Playground and Automation pages: batch job queues,
 * upload-rule pipelines, live server readiness and recent gateway/server output logs.
 */
export async function loadAiFlowInsights(
	principal: Principal,
	options: { logLimit?: number } = {},
	sources: AiRouteSources = readRouteSources(principal)
): Promise<AiFlowInsights> {
	const { servers } = sources;
	const shared = sources.shared.filter((item) => item.enabledForOrg);
	const jobs = safely(() => core.ai.products.listJobs(principal, 100), []);
	const rules = safely(() => core.ai.products.listUploadRules(principal), []);
	const runs = safely(() => core.ai.products.listUploadRuns(principal, undefined, 50), []);

	let queuedJobs = 0;
	let runningJobs = 0;
	let completedJobs = 0;
	let failedJobs = 0;
	let queuedItems = 0;
	let completedItems = 0;
	let failedItems = 0;
	for (const job of jobs) {
		if (job.status === 'queued') queuedJobs += 1;
		else if (job.status === 'running') runningJobs += 1;
		else if (job.status === 'completed') completedJobs += 1;
		else if (job.status === 'failed') failedJobs += 1;
		if (job.status === 'queued' || job.status === 'running') {
			queuedItems += Math.max(0, job.totalItems - job.completedItems - job.failedItems);
		}
		completedItems += job.completedItems;
		failedItems += job.failedItems;
	}

	let queuedRuns = 0;
	let approvedRuns = 0;
	let flaggedRuns = 0;
	let failedRuns = 0;
	for (const run of runs) {
		if (run.status === 'queued') queuedRuns += 1;
		else if (run.status === 'failed') failedRuns += 1;
		else if (run.flagged) flaggedRuns += 1;
		else approvedRuns += 1;
	}

	const routes: AiRouteStatus[] = [
		...servers.map((server) => ({
			route: server.name,
			status: server.status,
			engine: server.engine,
			tasks: server.tasks,
			scope: 'dedicated' as const
		})),
		...shared.map((item) => ({
			route: item.routeName,
			status: item.status,
			engine: item.engine,
			tasks: item.tasks,
			scope: 'shared' as const
		}))
	];

	let ready = 0;
	let starting = 0;
	let stopped = 0;
	let failed = 0;
	for (const item of routes) {
		if (item.status === 'ready') ready += 1;
		else if (item.status === 'stopped') stopped += 1;
		else if (item.status === 'failed') failed += 1;
		else starting += 1;
	}

	const canReadLogs = hasPermission(principal, 'logs:read');
	let recentLogs: AiFlowLogEntry[] = [];
	if (canReadLogs) {
		try {
			const aiScopes = core.logExplorer
				.readableScopes(principal)
				.filter((scope) => scope.kind === 'ai' && !scope.deleted)
				.map((scope) => ({ kind: scope.kind, id: scope.id }));
			if (aiScopes.length > 0) {
				const now = Date.now();
				const found = await core.logExplorer.search(principal, {
					scopes: aiScopes,
					from: now - 7 * 86_400_000,
					to: now,
					limit: options.logLimit ?? 25,
					order: 'desc'
				});
				recentLogs = found.records.map((rec) => ({
					id: rec.id,
					ts: rec.ts,
					severity: rec.severity,
					scopeName: rec.scopeName ?? (rec.scope.id === principal.orgId ? 'ai:gateway' : rec.scope.id),
					source: rec.source,
					body: rec.body,
					model: rec.attributes['ai.route'] ?? rec.attributes['ai.model'] ?? null,
					status: rec.attributes['http.status'] ?? null,
					durationMs: rec.attributes['duration_ms'] ?? null,
					errorCode: rec.attributes['error.code'] ?? null
				}));
			}
		} catch {
			recentLogs = [];
		}
	}

	return {
		queues: {
			queuedJobs,
			runningJobs,
			completedJobs,
			failedJobs,
			queuedItems,
			completedItems,
			failedItems,
			activeRules: rules.filter((rule) => rule.enabled).length,
			totalRules: rules.length,
			queuedRuns,
			approvedRuns,
			flaggedRuns,
			failedRuns
		},
		servers: {
			ready,
			starting,
			stopped,
			failed,
			total: routes.length,
			routes
		},
		recentLogs,
		canReadLogs
	};
}
