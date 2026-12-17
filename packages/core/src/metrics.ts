import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import { deployments, nodes, projects, releases } from '@yoal/db';
import { DEFAULT_LOG_EDGE_SAMPLE_RATE, resolveHaPlanes, type AgentPlaneReport, type Principal, type TelemetrySpoolGap } from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ValidationError } from './errors.ts';
import { parseJson } from './util.ts';
import { trafficFromAccessLogs } from './traffic-from-logs.ts';
import {
	TELEMETRY_NOT_INSTALLED,
	emptyTrafficReport,
	type TelemetryInterval,
	type TimeInput,
	type TrafficReport,
} from './telemetry.ts';

export interface StatusSummary {
	nodes: { total: number; online: number; offline: number };
	projects: number;
	deployments: { active: number; total: number };
	storageBytes: number;
	versions: { controlPlane: string; agent: string };
}

export interface TrafficWindow {
	from: TimeInput;
	to: TimeInput;
	interval: TelemetryInterval;
}

/** Dashboard payload: `available` separates "ClickHouse is down" from "quiet period". */
export interface TrafficView {
	permitted: boolean;
	available: boolean;
	report: TrafficReport;
	/**
	 * Minutes this range is known to be missing because an agent's bounded telemetry spool dropped
	 * them (HA-PLAN H28). The dashboard shades them instead of drawing zero traffic.
	 */
	gaps?: TelemetrySpoolGap[];
	/** Why telemetry is unavailable, when it is not. */
	reason?: string;
	/** False when the optional telemetry store is not installed (a normal state, D101). */
	installed?: boolean;
	/**
	 * Set when the report was estimated from sampled edge access lines because telemetry is not
	 * available (D438). `reason` and `installed` still say why.
	 */
	estimated?: { source: 'access-logs'; lines: number; truncated: boolean };
}

function unavailableReason(telemetry: { error: Error | null } | undefined): string {
	return telemetry?.error?.message ?? TELEMETRY_NOT_INSTALLED;
}

export class MetricsService {
	constructor(
		private readonly ctx: CoreContext,
		private readonly version = '0.1.0',
	) {}

	status(principal: Principal): StatusSummary {
		this.ctx.iam.require(principal, 'project:read', { type: 'org' });
		const nodeRows = this.ctx.db.select({ status: nodes.status }).from(nodes).all();
		const deploymentsRow = this.ctx.db
			.select({
				active: sql<number>`sum(case when ${deployments.status} = 'active' then 1 else 0 end)`,
				total: sql<number>`count(*)`,
			})
			.from(deployments)
			.innerJoin(projects, eq(projects.id, deployments.projectId))
			.where(
				and(eq(deployments.orgId, principal.orgId), ne(deployments.status, 'deleted'), isNull(projects.deletedAt)),
			)
			.get();
		const projectCount = this.ctx.db
			.select({ count: sql<number>`count(*)` })
			.from(projects)
			.where(and(eq(projects.orgId, principal.orgId), isNull(projects.deletedAt)))
			.get();
		const storage = this.ctx.db
			.select({ total: sql<number>`coalesce(sum(${releases.sizeBytes}), 0)` })
			.from(releases)
			.where(eq(releases.orgId, principal.orgId))
			.get();
		return {
			nodes: {
				total: nodeRows.length,
				online: nodeRows.filter((row) => row.status === 'online').length,
				offline: nodeRows.filter((row) => row.status === 'offline').length,
			},
			projects: projectCount?.count ?? 0,
			deployments: { active: deploymentsRow?.active ?? 0, total: deploymentsRow?.total ?? 0 },
			storageBytes: storage?.total ?? 0,
			versions: { controlPlane: this.version, agent: this.ctx.config.desiredAgentVersion ?? this.version },
		};
	}

	/**
	 * ClickHouse traffic for one project (every environment host), scoped by RBAC. Returns a
	 * `permitted: false` payload instead of throwing so a read-only token without metrics
	 * visibility can still open the project page.
	 */
	async trafficForProject(
		principal: Principal,
		projectSlug: string,
		window: TrafficWindow,
	): Promise<TrafficView> {
		const empty = { permitted: false, available: false, report: emptyTrafficReport() } as const;
		if (!principal.permissions.has('metrics:read')) return { ...empty };
		const project = this.ctx.projects.requireRow(principal, projectSlug);
		this.ctx.iam.require(principal, 'project:read', { type: 'project', id: project.id });
		const telemetry = this.ctx.telemetry;
		if (!telemetry || !(await telemetry.ready())) {
			return this.#fromAccessLogs(telemetry, project.orgId, { projectIds: [project.id] }, window);
		}
		const report = await telemetry.report({ ...window, projectId: project.id });
		return { permitted: true, available: true, report, gaps: this.#gaps(report, window, report.hosts.map((host) => host.key)) };
	}

	/**
	 * Traffic for one deployment, read at its preview host or at an environment host it serves
	 * now. Any other host is refused, so the host-only filter cannot reach another project. The
	 * query filters by host alone: an agent tags a bucket with its project only while the host is
	 * in its routes, so a project filter would drop a deleted preview's traffic.
	 */
	async trafficForDeployment(
		principal: Principal,
		projectSlug: string,
		deploymentId: string,
		host: string,
		window: TrafficWindow,
	): Promise<TrafficView> {
		const empty = { permitted: false, available: false, report: emptyTrafficReport() } as const;
		if (!principal.permissions.has('metrics:read')) return { ...empty };
		const project = this.ctx.projects.requireRow(principal, projectSlug);
		const deployment = this.ctx.deployments.detail(principal, project, deploymentId);
		this.ctx.iam.require(principal, 'project:read', {
			type: 'deployment',
			id: deployment.id,
			projectId: project.id,
			...(deployment.environmentId ? { environmentId: deployment.environmentId } : {}),
		});
		const hosts = [deployment.previewHost, ...deployment.serving.map((item) => item.host)];
		if (!hosts.includes(host)) throw new ValidationError('That host does not serve this deployment.');
		const telemetry = this.ctx.telemetry;
		if (!telemetry || !(await telemetry.ready())) {
			return this.#fromAccessLogs(telemetry, project.orgId, { projectIds: [project.id], host }, window);
		}
		const report = await telemetry.report({ ...window, host });
		return { permitted: true, available: true, report, gaps: this.#gaps(report, window, [host]) };
	}

	/** Fleet traffic for every project this principal can read. */
	async trafficOverview(principal: Principal, window: TrafficWindow): Promise<TrafficView> {
		if (!principal.permissions.has('metrics:read')) {
			return { permitted: false, available: false, report: emptyTrafficReport() };
		}
		// Fleet traffic for every project the caller can read. The list is already scoped per
		// project, so a guest without any project binding gets `permitted: false` rather than a
		// forbidden error.
		const scope = this.ctx.iam.scopeFilter(principal, 'project:read');
		if (scope !== 'all' && scope.size === 0) {
			return { permitted: false, available: false, report: emptyTrafficReport() };
		}
		const telemetry = this.ctx.telemetry;
		const projectIds = this.ctx.projects
			.list(principal, { includeDeleted: true })
			.map((project) => project.id)
			.filter((id) => scope === 'all' || scope.has(id));
		if (!telemetry || !(await telemetry.ready())) {
			return this.#fromAccessLogs(telemetry, principal.orgId, { projectIds }, window);
		}
		if (projectIds.length === 0) {
			return { permitted: true, available: true, report: emptyTrafficReport() };
		}
		const report = await telemetry.report({ ...window, projectIds });
		return {
			permitted: true,
			available: true,
			report,
			gaps: this.#gaps(report, window, scope === 'all' ? null : report.hosts.map((host) => host.key)),
		};
	}

	/**
	 * Without telemetry, estimate traffic from the edge's sampled access lines (D438). Falls back to
	 * the plain "telemetry unavailable" payload when there are none, so the dashboard keeps its
	 * install prompt on a quiet or brand-new install.
	 */
	#fromAccessLogs(
		telemetry: { error: Error | null; installed: boolean } | undefined,
		orgId: string,
		target: { projectIds: string[]; host?: string },
		window: TrafficWindow,
	): TrafficView {
		const unavailable: TrafficView = {
			permitted: true,
			available: false,
			report: emptyTrafficReport(),
			reason: unavailableReason(telemetry),
			installed: telemetry?.installed ?? false,
		};
		try {
			const estimate = trafficFromAccessLogs(this.ctx.sqlite, { ...target, ...window, orgId }, (projectId) => {
				try {
					return this.ctx.logSettings?.effective(orgId, projectId).edgeSampleRate ?? DEFAULT_LOG_EDGE_SAMPLE_RATE;
				} catch {
					return DEFAULT_LOG_EDGE_SAMPLE_RATE;
				}
			});
			if (estimate.lines === 0) return unavailable;
			return {
				...unavailable,
				available: true,
				report: estimate.report,
				estimated: { source: 'access-logs', lines: estimate.lines, truncated: estimate.truncated },
			};
		} catch (error) {
			console.error('[metrics] access-log traffic estimate failed:', (error as Error).message);
			return unavailable;
		}
	}

	/**
	 * Gap ranges for a traffic view. A project or deployment chart is filtered to the hosts that
	 * appears in its own report; the fleet overview sees every host. The spool is fleet-wide, so a
	 * project only inherits a gap when one of its hosts had buckets dropped.
	 */
	#gaps(report: TrafficReport, window: TrafficWindow, hosts: string[] | null): TelemetrySpoolGap[] {
		const fromMs = new Date(window.from).getTime();
		const toMs = new Date(window.to).getTime();
		if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) return [];
		// null means the fleet overview; an empty list means "none of my hosts", not "every host".
		const wanted = hosts === null ? null : hosts;
		return this.ctx.telemetrySpool.gapsFor(wanted, fromMs, toMs);
	}

	/**
	 * Unauthenticated fleet summary on `GET /metrics` (DESIGN §8: export only). Kept for callers
	 * that predate the scoped exporter; `MetricsExporter.render` is the full surface.
	 */
	async prometheus(): Promise<string> {
		return this.ctx.metricsExport.render(undefined, { section: 'all' });
	}

	/** The fleet counters that open every platform exposition. */
	platformLines(): string[] {
		const summary = this.rawSummary();
		const planes = resolveHaPlanes(this.ctx.cluster.get().ha);
		const lines = [
			'# HELP yoal_nodes_total Nodes known to the control plane.',
			'# TYPE yoal_nodes_total gauge',
			`yoal_nodes_total ${summary.nodes}`,
			'# HELP yoal_nodes_online Nodes currently online.',
			'# TYPE yoal_nodes_online gauge',
			`yoal_nodes_online ${summary.online}`,
			'# HELP yoal_projects_total Projects (apps), excluding the trash.',
			'# TYPE yoal_projects_total gauge',
			`yoal_projects_total ${summary.projects}`,
			'# HELP yoal_deployments_active Active deployments.',
			'# TYPE yoal_deployments_active gauge',
			`yoal_deployments_active ${summary.activeDeployments}`,
			'# HELP yoal_storage_bytes Release artifact bytes across every org.',
			'# TYPE yoal_storage_bytes gauge',
			`yoal_storage_bytes ${summary.storageBytes}`,
			'# HELP yoal_agent_desired_version_info Agent version the control plane wants nodes on.',
			'# TYPE yoal_agent_desired_version_info gauge',
			`yoal_agent_desired_version_info{version="${escape(summary.agentVersion)}"} 1`,
			'# HELP yoal_ha_plane_mode Active high-availability mode per plane (HA-PLANES H35).',
			'# TYPE yoal_ha_plane_mode gauge',
			`yoal_ha_plane_mode{plane="workloads",mode="${escape(planes.workloads)}"} 1`,
			`yoal_ha_plane_mode{plane="agent",mode="${escape(planes.agent)}"} 1`,
			`yoal_ha_plane_mode{plane="controlPlane",mode="${escape(planes.controlPlane)}"} 1`,
		];
		if (summary.dataplaneNodes.length > 0) {
			lines.push(
				'# HELP yoal_agent_dataplane_up Whether yoal-dataplane.service is active on an online node (1=up, 0=down).',
				'# TYPE yoal_agent_dataplane_up gauge',
			);
			for (const entry of summary.dataplaneNodes) {
				lines.push(`yoal_agent_dataplane_up{node="${escape(entry.name)}"} ${entry.active ? 1 : 0}`);
			}
		}
		return lines;
	}

	private rawSummary() {
		const nodeRows = this.ctx.db
			.select({ name: nodes.name, status: nodes.status, agentPlaneJson: nodes.agentPlaneJson })
			.from(nodes)
			.all();
		const deploymentsRow = this.ctx.db
			.select({ active: sql<number>`sum(case when ${deployments.status} = 'active' then 1 else 0 end)` })
			.from(deployments)
			.innerJoin(projects, eq(projects.id, deployments.projectId))
			.where(isNull(projects.deletedAt))
			.get();
		const projectCount = this.ctx.db
			.select({ count: sql<number>`count(*)` })
			.from(projects)
			.where(isNull(projects.deletedAt))
			.get();
		const storage = this.ctx.db.select({ total: sql<number>`coalesce(sum(${releases.sizeBytes}), 0)` }).from(releases).get();
		const dataplaneNodes = nodeRows
			.filter((row) => row.status === 'online' && row.agentPlaneJson)
			.map((row) => {
				const report = parseJson<AgentPlaneReport | null>(row.agentPlaneJson, null);
				return { name: row.name, active: Boolean(report?.dataplaneActive) };
			});
		return {
			nodes: nodeRows.length,
			online: nodeRows.filter((row) => row.status === 'online').length,
			projects: projectCount?.count ?? 0,
			activeDeployments: deploymentsRow?.active ?? 0,
			storageBytes: storage?.total ?? 0,
			agentVersion: this.ctx.config.desiredAgentVersion ?? '0.1.0',
			dataplaneNodes,
		};
	}
}

function escape(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}
