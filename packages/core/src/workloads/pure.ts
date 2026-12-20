/** Pure workload helpers: no context, no database. */
import {
	composeServiceImage,
	parseWorkloadReplicaId,
	pinnedImageReference,
	BUN_DEFAULT_COMMAND,
	placementSpecSchema,
	type ComposeRoute,
	type ComposeSpec,
	type WorkloadRuntime,
	type WorkloadSpec,
	type WorkloadStatus,
} from '@yoal/contracts';
import { storedRuntime } from '../runtime-tier.ts';
import { parseJson, sha256Hex } from '../util.ts';
import type { ProjectRow } from '../projects.ts';

/** Slice budget a workload reserves: one share per replica (D90). */
export function reservedMemoryMb(spec: Pick<WorkloadSpec, 'memoryMb' | 'replicas'>): number {
	return spec.memoryMb * (spec.replicas ?? 1);
}

const STATUS_RANK: Record<WorkloadStatus, number> = { failed: 4, pending: 3, starting: 2, stopped: 1, running: 0 };

/**
 * Fold replica reports (`<id>-r<n>`) into one report per workload: the worst status wins and
 * restarts is the largest count, so one crash-looping copy marks the pool failed.
 */
export function aggregateReplicaReports(
	reports: Array<{ id: string; status: WorkloadStatus; restarts: number }>,
): Array<{ id: string; status: WorkloadStatus; restarts: number }> {
	const merged = new Map<string, { id: string; status: WorkloadStatus; restarts: number }>();
	for (const report of reports) {
		const { workloadId } = parseWorkloadReplicaId(report.id);
		const current = merged.get(workloadId);
		if (!current) {
			merged.set(workloadId, { id: workloadId, status: report.status, restarts: report.restarts });
			continue;
		}
		if (STATUS_RANK[report.status] > STATUS_RANK[current.status]) current.status = report.status;
		current.restarts = Math.max(current.restarts, report.restarts);
	}
	return [...merged.values()];
}

/**
 * The upstream Caddy proxies to on the workload's node. Socket activation is the default.
 *
 * `id` is the socket id: a function passes its desired-state id — the workload id for replica 0
 * and `<id>-r<n>` for the rest (phase 4, `workloadReplicaId`) — so every host has its own socket.
 * Processes and containers pass the project id, which is the socket the helper has always created.
 */
export function upstreamFor(id: string, spec: WorkloadSpec): string {
	// Workers have no route; the value is never dialled and marks the row in listings.
	if (spec.ingress === 'none') return 'none';
	// A compose stack's primary route is the project's own host; other routes carry their own
	// loopback port in the desired-state route list.
	if (spec.runtime === 'compose') {
		const route = spec.compose ? primaryComposeRoute(spec.compose) : null;
		return `127.0.0.1:${route?.hostPort ?? spec.port}`;
	}
	// Functions are socket-activated like a process app (D110): workerd takes the listener.
	if ((spec.runtime === 'process' || spec.runtime === 'function') && spec.socketActivation)
		return `unix//run/yoal-workloads/${id}.sock`;
	return `127.0.0.1:${spec.port}`;
}

/** The route the project's own host serves (the first one when the file marked none); null for a fully private stack. */
export function primaryComposeRoute(spec: Pick<ComposeSpec, 'routes'>): ComposeRoute | null {
	return spec.routes.find((route) => route.primary) ?? spec.routes[0] ?? null;
}

/** Whole-stack admission: every service reserves its own memory. */
export function composeMemoryMb(spec: Pick<ComposeSpec, 'services'>): number {
	return spec.services.reduce((total, service) => total + service.memoryMb, 0);
}

/** Whole-stack CPU reservation, rounded like a single workload's. */
export function composeCpus(spec: Pick<ComposeSpec, 'services'>): number {
	return spec.services.reduce((total, service) => total + service.cpus, 0);
}

/**
 * Stable hash of the parts that affect activation, so the agent knows when to re-fetch values.
 * `databases` is the attachment fingerprint; it is left out when empty so projects without
 * databases keep their existing version (no restart on upgrade).
 */
export function activationVersion(spec: WorkloadSpec, databases = ''): string {
	return sha256Hex(
		JSON.stringify({
			env: spec.env,
			secrets: spec.secrets,
			command: spec.command,
			image: spec.image,
			// Only pinned deployments carry it (R1), so every existing workload keeps its version.
			...(spec.imageDigest ? { imageDigest: spec.imageDigest } : {}),
			port: spec.port,
			...(databases ? { databases } : {}),
			// Only present when set, so existing workloads keep their version (no restart on upgrade).
			// `replicas` is left out on purpose: scaling adds or removes copies without restarting any.
			...(spec.ingress === 'none' ? { ingress: 'none' } : {}),
			...(spec.runner ? { runner: spec.runner } : {}),
			// A binding or compatibility change must restart the host, so the function spec is part of
			// the activation hash (D110). Omitted for every other tier, keeping existing versions.
			...(spec.function ? { function: spec.function } : {}),
			// An override changes the service account the token names, so it must re-apply. The token
			// itself is never hashed: a refresh must not restart the workload.
			...(spec.identity ? { identity: spec.identity } : {}),
			// Services, images, commands and routes are the compose program; any change re-renders.
			...(spec.compose ? { compose: spec.compose } : {}),
		}),
	);
}

/**
 * The image reference a node runs: `<registry>/<repository>@<digest>` once a deploy pinned it (R1),
 * else the image as configured (local images, runners, deployments from before pinning).
 */
export function desiredImage(spec: Pick<WorkloadSpec, 'image' | 'imageDigest'>): string | undefined {
	if (!spec.image) return undefined;
	return spec.imageDigest ? pinnedImageReference(spec.image, spec.imageDigest) : spec.image;
}

/**
 * The compose block a node renders: every service names the image it runs, pinned to the digest
 * its deploy resolved. The digest travels inside `image` (never as its own field), so a node on an
 * older agent or helper receives exactly the shape it already validates.
 */
export function desiredCompose(spec: ComposeSpec): ComposeSpec {
	if (!spec.services.some((service) => service.imageDigest)) return spec;
	return {
		...spec,
		services: spec.services.map(({ imageDigest, ...service }) => ({
			...service,
			image: composeServiceImage({ image: service.image, imageDigest }),
		})),
	};
}

/** Capabilities a node reported in its last heartbeat; empty for agents that predate them. */
export function nodeCapabilities(json: string | null): string[] {
	const parsed = parseJson<unknown>(json, []);
	return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
}

/** `storedRuntime` narrowed for a workload row, whose CHECK only allows process/container. */
export function storedWorkloadRuntime(runtime: WorkloadRuntime): 'process' | 'container' {
	return storedRuntime(runtime) as 'process' | 'container';
}

export function placementSpecFor(project: ProjectRow): import('@yoal/contracts').PlacementSpec | null {
	if (!project.placementJson) return null;
	try {
		const parsed = placementSpecSchema.safeParse(JSON.parse(project.placementJson));
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

/**
 * Clear the Bun default from a Node.js process app (D125), so the node runs its package.json
 * `start` script instead. A spec still carrying `bun run start` (the starting value of a new
 * process project, or one saved before the engine was switched) gets no command; any other
 * explicit command is the user's and is left alone.
 */
export function withEngineCommand(spec: WorkloadSpec): WorkloadSpec {
	if (spec.runtime !== 'process' || spec.engine !== 'node' || !spec.command) return spec;
	const bun = BUN_DEFAULT_COMMAND;
	const isBunDefault = spec.command.length === bun.length && spec.command.every((arg, index) => arg === bun[index]);
	if (!isBunDefault) return spec;
	const { command: _bun, ...rest } = spec;
	return rest as WorkloadSpec;
}

/** Host memory in use as a percentage, from the node's last heartbeat; 0 when it has not reported. */
export function hostMemoryPercent(statsJson: string | null): number {
	const stats = parseJson<{ memoryBytes?: number; memoryTotalBytes?: number } | null>(statsJson, null);
	if (!stats?.memoryBytes || !stats.memoryTotalBytes) return 0;
	return (stats.memoryBytes / stats.memoryTotalBytes) * 100;
}
