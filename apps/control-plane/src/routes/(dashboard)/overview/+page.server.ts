import type { BuildView, DatabaseView, DomainView, StorageView } from '@yoal/contracts';
import { fail } from '@sveltejs/kit';
import { hasPermission } from '@yoal/contracts';
import { ONBOARDING_CARD_ID, onboardingChecklist } from '@yoal/core';
import type { DeploymentView, NodeView, StatusSummary } from '@yoal/core';
import type { Actions, PageServerLoad } from './$types';
import { core } from '#lib/server/core.js';
import { canConfigurePlatform, currentSection } from '#lib/server/platform-config.js';
import { userHasSecondFactor } from '#lib/server/second-factor.js';
import { failStatus, toFormFailure } from '../_lib/errors.js';
import { trafficRanges, parseTrafficRange, trafficRangeHref } from '#lib/server/traffic-range.js';
import { buildAttention } from './attention.js';
import { summariseResources } from './resources.js';
import { lastHourTrend } from './trend.server.js';

/** One row of the activity feed: a deployment or a git build. */
export type ActivityItem =
	| { kind: 'deployment'; at: string; deployment: DeploymentView }
	| { kind: 'build'; at: string; build: BuildView };

export interface DataService {
	kind: 'database' | 'storage';
	name: string;
	status: string;
	label: string;
	nodeName: string | null;
	usedBytes: number | null;
	budgetBytes: number;
	/** Databases: last backup outcome. Storage: bucket count. */
	note: string | null;
	noteTone: 'danger' | 'muted';
}

const MB = 1024 * 1024;

/** Run a read that some principals are not allowed to make; denied reads become `fallback`. */
function attempt<T>(read: () => T, fallback: T): T {
	try {
		return read();
	} catch {
		return fallback;
	}
}

/**
 * Fleet overview (DESIGN §8): a cheap summary built from the service layer. Every read is
 * permission-checked by the service, so a narrow principal sees a smaller page, never an error.
 */
export const load: PageServerLoad = async ({ locals, url }) => {
	const principal = locals.principal!;
	const now = Date.now();

	const status: StatusSummary | null = attempt(() => core.metrics.status(principal), null);
	const allProjects = core.projects.list(principal, { includeDeleted: true });
	const everything = allProjects.filter((project) => project.deletedAt === null);
	// Functions are their own product (D110); the Projects card and counts leave them out.
	const projects = everything.filter((project) => project.runtime !== 'function');

	const trafficRange = parseTrafficRange(url.searchParams.get('range'));
	const [traffic, usage] = await Promise.all([
		core.metrics.trafficOverview(principal, {
			from: trafficRange.from,
			to: trafficRange.to,
			interval: trafficRange.interval
		}),
		Promise.resolve(attempt(() => core.usage.view(principal), null)).catch(() => null)
	]);
	const trafficLinks = Object.fromEntries(
		trafficRanges.map((range) => [range.key, trafficRangeHref(url, range.key)])
	);
	const projectNames = Object.fromEntries(
		allProjects.map((project) => [project.id, { name: project.name, slug: project.slug }])
	);

	let nodesDenied = false;
	let nodes: NodeView[] = [];
	try {
		nodes = core.nodes.list(principal);
	} catch {
		nodesDenied = true;
	}

	// Capacity is platform-level: only an admin can see other nodes' slice budgets.
	let capacity: { sliceMemoryMb: number; reservedMemoryMb: number; workloads: number } | null =
		null;
	if (core.ctx.platformIam.canView(principal)) {
		const rows = attempt(() => core.workloads.capacity(principal), null);
		if (rows)
			capacity = {
				sliceMemoryMb: rows.reduce((sum, item) => sum + item.sliceMemoryMb, 0),
				reservedMemoryMb: rows.reduce((sum, item) => sum + item.reservedMemoryMb, 0),
				workloads: rows.reduce((sum, item) => sum + item.workloadCount, 0)
			};
	}

	const domains: DomainView[] | null = attempt(() => core.domains.list(principal), null);
	const databases: DatabaseView[] | null = attempt(() => core.databases.list(principal), null);
	const storage: StorageView[] | null = attempt(() => core.storage.list(principal), null);

	const recentProjectIds = everything.slice(0, 40).map((project) => project.id);
	const deployments: DeploymentView[] = attempt(
		() => core.deployments.listForProjects(principal, recentProjectIds, { perProject: 5 }),
		[]
	);
	const buildsResult = attempt(
		() => core.builds.listForProjects(principal, recentProjectIds, { perProject: 10 }),
		{ builds: [] as BuildView[], readable: everything.length === 0 }
	);
	const builds: BuildView[] = buildsResult.builds;
	const buildsReadable = buildsResult.readable;
	const activeBuilds = builds.filter(
		(build) => build.status === 'queued' || build.status === 'building'
	);

	const attention = buildAttention({
		now,
		nodes,
		databases,
		storage,
		deployments,
		builds,
		domains,
		quotaWarnings: usage?.warnings ?? []
	});

	// --- data services ------------------------------------------------------------------------

	const dataServices: DataService[] = [
		...(databases ?? []).map((db): DataService => ({
			kind: 'database',
			name: db.name,
			status: db.status,
			label: `${db.engineLabel} ${db.version}`,
			nodeName: db.nodeName,
			usedBytes: db.sizeBytes,
			budgetBytes: db.storageMb * MB,
			note:
				db.backup.lastBackupStatus === 'failed'
					? 'Last backup failed'
					: db.backup.lastBackupAt
						? null
						: db.backup.enabled
							? 'No backup yet'
							: 'Backups off',
			noteTone: db.backup.lastBackupStatus === 'failed' ? 'danger' : 'muted'
		})),
		...(storage ?? []).map((st): DataService => ({
			kind: 'storage',
			name: st.name,
			status: st.status,
			label: `${st.buckets.length} ${st.buckets.length === 1 ? 'bucket' : 'buckets'}${st.public ? ' · public' : ''}`,
			nodeName: st.nodeName,
			usedBytes: st.usedBytes,
			budgetBytes: st.storageMb * MB,
			note: null,
			noteTone: 'muted'
		}))
	];

	const activity: ActivityItem[] = [
		...deployments.map((deployment) => ({
			kind: 'deployment' as const,
			at: deployment.createdAt,
			deployment
		})),
		// Successful builds are followed by a deployment row; show builds that are running or failed.
		...builds
			.filter((build) => build.status !== 'succeeded')
			.map((build) => ({ kind: 'build' as const, at: build.createdAt, build }))
	]
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
		.slice(0, 10);

	// --- get started (D370) ----------------------------------------------------------------------
	// Facts only, read from what this load already has; the steps and their checks live in core.

	const dismissed = core.inbox.notifications
		.preferences(principal.userId)
		.dismissedCards.includes(ONBOARDING_CARD_ID);
	const configuresPlatform = canConfigurePlatform(principal);
	const newestProject = [...projects].sort(
		(a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
	)[0];
	const checklist = onboardingChecklist({
		nodesOnline: nodesDenied ? null : nodes.filter((node) => node.status === 'online').length,
		canAddNode: core.ctx.platformIam.can(principal, 'platform:nodes'),
		projects: projects.length,
		firstProjectSlug: newestProject?.slug ?? null,
		canCreateProject: hasPermission(principal, 'project:create'),
		deployed:
			everything.some((project) => project.productionDeploymentId !== null) ||
			deployments.some(
				(deployment) => deployment.status === 'active' || deployment.status === 'inactive'
			),
		liveDomains: domains
			? domains.filter((d) => d.status === 'verified' || d.status === 'active').length
			: null,
		canCreateDomain: hasPermission(principal, 'domain:create'),
		// Owners only: `iam:manage-owners` is the owner's own permission (IAM.md I4).
		ownerSecondFactor: hasPermission(principal, 'iam:manage-owners')
			? userHasSecondFactor(principal.userId)
			: null,
		emailConfigured: configuresPlatform
			? currentSection('email').configured ||
				attempt(() => core.email.platformMailRoute() !== null, false)
			: null,
		backupsConfigured: configuresPlatform ? currentSection('backups').configured : null
	});

	return {
		/** Null once every required step is done, or after this person dismissed the card. */
		getStarted: dismissed || checklist.complete ? null : checklist,
		status,
		projects: [...projects]
			.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
			.slice(0, 6),
		projectCount: projects.length,
		liveProjects: projects.filter((project) => project.productionDeploymentId !== null).length,
		traffic,
		trafficRange,
		trafficRanges,
		trafficLinks,
		projectNames,
		nodes,
		nodesDenied,
		resources: nodesDenied ? null : withTrend(principal, summariseResources(nodes, now), now),
		capacity,
		domains: domains
			? {
					total: domains.length,
					live: domains.filter((d) => d.status === 'verified' || d.status === 'active').length
				}
			: null,
		databases: databases
			? {
					total: databases.length,
					running: databases.filter((db) => db.status === 'running').length,
					bytes: databases.reduce((sum, db) => sum + (db.sizeBytes ?? 0), 0)
				}
			: null,
		storage: storage
			? {
					total: storage.length,
					running: storage.filter((st) => st.status === 'running').length,
					bytes: storage.reduce((sum, st) => sum + (st.usedBytes ?? 0), 0),
					objects: storage.reduce((sum, st) => sum + (st.objects ?? 0), 0)
				}
			: null,
		dataServices,
		builds: { active: activeBuilds.length, readable: buildsReadable },
		activity,
		attention
	};
};

function withTrend(
	principal: Parameters<typeof lastHourTrend>[0],
	summary: ReturnType<typeof summariseResources>,
	now: number
) {
	return { ...summary, trend: lastHourTrend(principal, summary, now) };
}

export const actions: Actions = {
	/** Hide the "Get started" card for this person (D370); `restore` is the toast's Undo. */
	dismissGetStarted: ({ locals }) => {
		try {
			core.inbox.notifications.setCardDismissed(locals.principal!, ONBOARDING_CARD_ID, true);
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
		return { dismissed: true };
	},
	restoreGetStarted: ({ locals }) => {
		try {
			core.inbox.notifications.setCardDismissed(locals.principal!, ONBOARDING_CARD_ID, false);
		} catch (error) {
			return fail(failStatus(error), toFormFailure(error));
		}
		return { dismissed: false };
	}
};
