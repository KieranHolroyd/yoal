import { error } from '@sveltejs/kit';
import { compareSemver, parseSemver, type Principal } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import {
	availableUpdate,
	currentChannel,
	readUpdateStatus,
	selfUpdateAvailability,
	updateInFlight
} from '#lib/server/self-update.js';
import { platformVersion } from '#lib/server/version.js';
import { buildAttention } from '../overview/attention.js';
import { navHints } from '../settings/_lib/hints.server.js';
import { sectionForPath } from '../settings/_lib/sections.js';
import type {
	HaFacts,
	NodeFacts,
	OrganisationFacts,
	StorageFacts,
	UpdateFacts
} from './_lib/overview.js';
import type { PageServerLoad } from './$types';

/** Run a read the service may refuse this viewer; a refused read leaves its card out. */
function attempt<T>(read: () => T): T | null {
	try {
		return read();
	} catch {
		return null;
	}
}

function nodeFacts(principal: Principal): NodeFacts | null {
	const nodes = attempt(() => core.nodes.list(principal));
	if (!nodes) return null;
	const target = core.ctx.config.desiredAgentVersion ?? null;
	const wanted = parseSemver(target);
	const counts = new Map<string | null, number>();
	let behind = 0;
	for (const node of nodes) {
		const version = node.agentVersion ?? node.version ?? null;
		counts.set(version, (counts.get(version) ?? 0) + 1);
		const running = parseSemver(node.agentVersion);
		if (wanted && !(running && compareSemver(running, wanted) >= 0)) behind += 1;
	}
	const order = (version: string | null) => parseSemver(version);
	const versions = [...counts.entries()]
		.map(([version, count]) => ({ version, count }))
		.sort((a, b) => {
			const [left, right] = [order(a.version), order(b.version)];
			if (left && right) return compareSemver(right, left);
			return Number(Boolean(right)) - Number(Boolean(left));
		});
	const rollout = attempt(() => core.nodeRollouts.active(principal));
	return {
		total: nodes.length,
		online: nodes.filter((node) => node.status === 'online').length,
		offline: nodes.filter((node) => node.status === 'offline').length,
		draining: nodes.filter((node) => node.status === 'draining').length,
		versions,
		target,
		behind,
		rollout:
			rollout && (rollout.status === 'running' || rollout.status === 'paused')
				? { status: rollout.status, targetVersion: rollout.targetVersion, detail: rollout.detail }
				: null,
		// The same rules and wording as the main Overview, for the nodes alone.
		problems: buildAttention({
			now: Date.now(),
			nodes,
			databases: null,
			storage: null,
			deployments: [],
			builds: [],
			domains: null,
			quotaWarnings: []
		}).map((item) => ({
			id: item.id,
			tone: item.tone,
			title: item.title,
			detail: item.detail,
			section: sectionForPath(item.href)?.id ?? 'nodes'
		}))
	};
}

function updateFacts(principal: Principal): UpdateFacts | null {
	if (!core.ctx.platformIam.can(principal, 'platform:updates')) return null;
	const status = readUpdateStatus();
	return {
		current: platformVersion,
		channel: currentChannel(),
		availability: selfUpdateAvailability(),
		inFlight: updateInFlight(status),
		approval: status && !status.running ? (status.approval?.version ?? null) : null
	};
}

function haFacts(principal: Principal): HaFacts | null {
	// HA mode off (D519): no HA card and no HA findings on a single-host install.
	if (!core.ctx.cluster.haModeEnabled()) return null;
	const view = attempt(() => core.ha.view(principal));
	if (!view) return null;
	const warnings = view.findings.filter((finding) => finding.severity === 'warning');
	const first =
		view.findings.find((finding) => finding.severity === 'blocker') ?? warnings[0] ?? null;
	return {
		profile: view.profile,
		blockers: view.blockers,
		warnings: warnings.length,
		first: first?.title ?? null
	};
}

function storageFacts(principal: Principal): StorageFacts | null {
	const overview = attempt(() => core.disks.overview(principal));
	if (!overview) return null;
	return {
		onboarding: overview.onboarding,
		tiers: overview.tiers,
		unhealthy: overview.nodes
			.flatMap((node) => node.disks)
			.filter((disk) => disk.status === 'missing' || disk.status === 'failed')
			.map((disk) => ({
				id: disk.id,
				name: disk.name,
				nodeName: disk.nodeName,
				status: disk.status,
				message: disk.message
			}))
	};
}

/** Counts only: the Organisations page lists them, with what each one uses. */
function organisationFacts(principal: Principal): OrganisationFacts | null {
	if (!core.ctx.platformIam.allows(principal, 'platform:orgs')) return null;
	return attempt(() => {
		const sqlite = core.ctx.sqlite;
		const states = sqlite
			.query<{ status: string; n: number }, []>(
				`SELECT s.status AS status, COUNT(*) AS n FROM org_state s
				 JOIN organization o ON o.id = s.org_id
				 WHERE s.status IN ('suspended', 'deleting') GROUP BY s.status`
			)
			.all();
		const of = (status: string) => states.find((row) => row.status === status)?.n ?? 0;
		return {
			total:
				sqlite.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM organization').get()?.n ?? 0,
			suspended: of('suspended'),
			deleting: of('deleting')
		};
	});
}

/**
 * Platform → Overview (D317): is this install healthy, and what should an operator do next. Every
 * awaited read is a few rows from the control database or a small file; the two checks that leave
 * the process (the backup check inside `hints`, the newest release on GitHub) are streamed.
 */
export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal;
	if (!principal || !core.ctx.platformIam.canView(principal))
		error(403, 'The platform overview is for the people who run this install.');
	const updates = updateFacts(principal);
	return {
		hints: navHints(principal),
		overview: {
			nodes: nodeFacts(principal),
			updates,
			ha: haFacts(principal),
			storage: storageFacts(principal),
			organisations: organisationFacts(principal)
		},
		/** The newer release, if any. Cached for five minutes; a cold check asks GitHub. */
		availableUpdate: updates ? availableUpdate().catch(() => null) : null,
		/** When these facts were read, so the page can say how old its verdict is (D375). */
		checkedAt: new Date().toISOString()
	};
};
