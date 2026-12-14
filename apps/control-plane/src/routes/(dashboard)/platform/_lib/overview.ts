import type { HaProfile } from '@yoal/contracts';
import type { Tone } from '#lib/status.js';
import { formatBytes, plural } from '../../_lib/format.js';
import type { BackupStatus } from '../../settings/_lib/backup-status.js';
import type { SectionId } from '../../settings/_lib/sections.js';

/**
 * Platform → Overview as pure functions: what needs attention, and the state each subsystem card
 * shows. The load sends compact facts; the page calls these with the facts, the two streamed
 * checks (backups, the newest release) and the live notices, so the rules are testable without it.
 */

// ---------------------------------------------------------------------- facts

/** Something on this install that wants an operator, with the section that fixes it. */
export interface PlatformAttention {
	id: string;
	tone: 'danger' | 'warning' | 'info';
	title: string;
	/** One line of why. */
	detail: string | null;
	/** The page resolves the link from the section registry. */
	section: SectionId;
	/** A query string for that section, such as `?onboarding=1`. */
	query?: string;
}

export interface NodeFacts {
	total: number;
	online: number;
	offline: number;
	draining: number;
	/** Agent versions in use, newest first; `null` is a node that has not reported one. */
	versions: Array<{ version: string | null; count: number }>;
	/** The release nodes should run: the control plane's own (D99). */
	target: string | null;
	/** Nodes not on `target` yet, counted the way the Nodes page counts them. */
	behind: number;
	rollout: { status: 'running' | 'paused'; targetVersion: string; detail: string | null } | null;
	/** Offline nodes and nearly full disks, worded as on the main Overview. */
	problems: PlatformAttention[];
}

export interface UpdateFacts {
	current: string;
	channel: string;
	/** As `selfUpdateAvailability()`: a dev server is `unmanaged`. */
	availability: 'unmanaged' | 'not-enabled' | 'ready';
	inFlight: boolean;
	/** The version stopped until its destructive migrations are approved. */
	approval: string | null;
}

/** The newer release, null when there is none, `undefined` while the check is still running. */
export type AvailableUpdate = { current: string; latest: string } | null | undefined;

export interface HaFacts {
	profile: HaProfile;
	blockers: number;
	warnings: number;
	/** The title of the most severe preflight finding. */
	first: string | null;
}

export interface TierFacts {
	disks: number;
	sizeBytes: number;
	freeBytes: number;
}

export interface StorageFacts {
	onboarding: 'pending' | 'done' | 'skipped';
	tiers: { fast: TierFacts; bulk: TierFacts };
	/** Disks that are missing or failed. */
	unhealthy: Array<{
		id: string;
		name: string;
		nodeName: string | null;
		status: string;
		message: string | null;
	}>;
}

export interface OrganisationFacts {
	total: number;
	suspended: number;
	deleting: number;
}

/** From the navigation hints; owners only. */
export interface SetupFacts {
	email: boolean;
	alerts: boolean;
}

// ------------------------------------------------------------------ attention

export interface AttentionInput {
	nodes: NodeFacts | null;
	updates: UpdateFacts | null;
	available: AvailableUpdate;
	ha: HaFacts | null;
	storage: StorageFacts | null;
	setup: SetupFacts | null;
	/** `undefined` while the backup check is still running; null when it could not be read. */
	backups: BackupStatus | null | undefined;
	/** Standing notices that point at a Platform section (shared-domain mode). */
	notices: PlatformAttention[];
	/** Every section the viewer may open; an item whose section is not among them is left out. */
	open: ReadonlySet<SectionId>;
}

const SEVERITY = { danger: 0, warning: 1, info: 2 } as const;

/**
 * Real problems and pending work only, most severe first. A subsystem that is merely off (HA on
 * `single`, backups saved for a dev server) is a choice, not a problem, and is left to its card.
 */
export function platformAttention(input: AttentionInput): PlatformAttention[] {
	const { nodes, updates, available, ha, storage, setup, backups } = input;
	const items: PlatformAttention[] = [];

	if (nodes) {
		// "Prune under Maintenance" is an organisation page; without it the node is where to look.
		for (const problem of nodes.problems)
			items.push(input.open.has(problem.section) ? problem : { ...problem, section: 'nodes' });
		if (nodes.total === 0)
			items.push({
				id: 'nodes:none',
				tone: 'info',
				title: 'No node has joined yet',
				detail: 'Sites, apps and databases need at least one machine to run on.',
				section: 'nodes'
			});
		if (nodes.rollout?.status === 'paused')
			items.push({
				id: 'nodes:rollout',
				tone: 'warning',
				title: `The fleet update to ${nodes.rollout.targetVersion} is paused`,
				detail: nodes.rollout.detail ?? 'Resume or cancel it from Nodes.',
				section: 'nodes'
			});
		else if (!nodes.rollout && nodes.behind > 0 && nodes.target)
			items.push({
				id: 'nodes:behind',
				tone: 'warning',
				title: `${nodes.behind} ${plural(nodes.behind, 'node runs', 'nodes run')} an older version than the control plane`,
				detail: `Update ${nodes.behind === 1 ? 'it' : 'them'} to ${nodes.target} so every machine runs the same release.`,
				section: 'nodes'
			});
	}

	if (updates) {
		if (updates.approval)
			items.push({
				id: 'update:approval',
				tone: 'warning',
				title: `Yoal ${updates.approval} is waiting for your approval`,
				detail:
					'It changes or removes existing data in the control database, so the updater stopped before installing it.',
				section: 'updates'
			});
		else if (available)
			items.push({
				id: 'update:available',
				tone: 'info',
				title: `Yoal ${available.latest} is available`,
				detail: `You are running ${available.current}. Updates are test-booted against a copy of your data and roll back on their own.`,
				section: 'updates'
			});
		if (updates.availability === 'not-enabled')
			items.push({
				id: 'update:not-enabled',
				tone: 'info',
				title: 'Dashboard updates are not enabled on this host',
				detail: 'Run “sudo yoal-update-self check” on the server once.',
				section: 'updates'
			});
	}

	if (ha && ha.profile !== 'single') {
		if (ha.blockers > 0)
			items.push({
				id: 'ha:blockers',
				tone: 'danger',
				title: 'High availability is degraded',
				detail: findingLine(ha.first, ha.blockers, 'blocker'),
				section: 'high-availability'
			});
		else if (ha.warnings > 0)
			items.push({
				id: 'ha:warnings',
				tone: 'warning',
				title: `High availability has ${ha.warnings} ${plural(ha.warnings, 'warning')}`,
				detail: findingLine(ha.first, ha.warnings, 'warning'),
				section: 'high-availability'
			});
	}

	if (storage) {
		if (storage.onboarding === 'pending')
			items.push({
				id: 'storage:onboarding',
				tone: 'warning',
				title: 'Storage is not set up',
				detail:
					'Choose where databases, object storage, app volumes and builds live before you deploy.',
				section: 'storage',
				query: '?onboarding=1'
			});
		for (const disk of storage.unhealthy)
			items.push({
				id: `disk:${disk.id}`,
				tone: 'danger',
				title: `Disk ${disk.name}${disk.nodeName ? ` on ${disk.nodeName}` : ''} is ${disk.status}`,
				detail: disk.message ?? 'Whatever is stored on it is unavailable until it is back.',
				section: 'storage'
			});
	}

	if (backups && (backups.tone === 'danger' || backups.tone === 'warning'))
		items.push({
			id: 'backups',
			tone: backups.tone,
			title: `Platform backups: ${backups.label.toLowerCase()}`,
			detail: backups.detail,
			section: 'backups'
		});

	if (setup) {
		if (!setup.email)
			items.push({
				id: 'setup:email',
				tone: 'warning',
				title: 'Outbound email is not set up',
				detail: 'Sign-in links and invitations only reach the server log.',
				section: 'notifications'
			});
		if (!setup.alerts)
			items.push({
				id: 'setup:alerts',
				tone: 'warning',
				title: 'No alert channel is set up',
				detail: 'Nobody hears about an offline node or a failed backup.',
				section: 'notifications'
			});
	}

	items.push(...input.notices);

	return items
		.filter((item) => input.open.has(item.section))
		.sort((a, b) => SEVERITY[a.tone] - SEVERITY[b.tone]);
}

function findingLine(first: string | null, count: number, kind: string): string {
	if (!first) return `The preflight reports ${count} ${plural(count, kind)}.`;
	return count > 1 ? `${first}, and ${count - 1} more.` : `${first}.`;
}

// ---------------------------------------------------------------------- cards

/** What one subsystem card shows: its state as a badge, and a line or two of figures. */
export interface CardState {
	tone: Tone;
	label: string;
	lines: string[];
}

export function nodesCard(nodes: NodeFacts): CardState {
	if (nodes.total === 0)
		return { tone: 'neutral', label: 'None yet', lines: ['No machine has joined this install.'] };
	const versions =
		nodes.versions.length === 1
			? `All on ${nodes.versions[0]!.version ?? 'an unreported version'}`
			: nodes.versions
					.map((entry) => `${entry.count} on ${entry.version ?? 'an unreported version'}`)
					.join(' · ');
	const lines = [`${nodes.online} of ${nodes.total} online`, versions];
	if (nodes.offline > 0) return { tone: 'danger', label: `${nodes.offline} offline`, lines };
	if (nodes.rollout)
		return {
			tone: nodes.rollout.status === 'paused' ? 'warning' : 'info',
			label: nodes.rollout.status === 'paused' ? 'Update paused' : 'Updating',
			lines
		};
	if (nodes.draining > 0) return { tone: 'warning', label: `${nodes.draining} draining`, lines };
	if (nodes.behind > 0) return { tone: 'warning', label: `${nodes.behind} behind`, lines };
	return { tone: 'success', label: 'All online', lines };
}

export function updatesCard(updates: UpdateFacts, available: AvailableUpdate): CardState {
	const lines = [`Running ${updates.current} on the ${updates.channel} channel`];
	if (updates.inFlight) return { tone: 'info', label: 'Updating', lines };
	if (updates.approval)
		return {
			tone: 'warning',
			label: 'Needs approval',
			lines: [...lines, `${updates.approval} is waiting for its migrations to be approved.`]
		};
	if (updates.availability === 'unmanaged')
		return {
			tone: 'neutral',
			label: 'Not installed',
			lines: [...lines, 'Not an installed release, so there is nothing to update.']
		};
	if (available === undefined) return { tone: 'neutral', label: 'Checking', lines };
	if (available) return { tone: 'brand', label: `${available.latest} available`, lines };
	return { tone: 'success', label: 'Up to date', lines };
}

export function haCard(ha: HaFacts, profileName: string): CardState {
	if (ha.profile === 'single')
		return {
			tone: 'neutral',
			label: 'Off',
			lines: [`Profile: ${profileName}`, 'One machine serves everything; recovery is by hand.']
		};
	const lines = [`Profile: ${profileName}`];
	if (ha.blockers > 0)
		return {
			tone: 'danger',
			label: 'Degraded',
			lines: [...lines, findingLine(ha.first, ha.blockers, 'blocker')]
		};
	if (ha.warnings > 0)
		return {
			tone: 'warning',
			label: `${ha.warnings} ${plural(ha.warnings, 'warning')}`,
			lines: [...lines, findingLine(ha.first, ha.warnings, 'warning')]
		};
	return {
		tone: 'success',
		label: 'Healthy',
		lines: [...lines, 'The preflight finds no blockers.']
	};
}

export function backupsCard(status: BackupStatus | null | undefined): CardState {
	if (status === undefined)
		return {
			tone: 'neutral',
			label: 'Checking',
			lines: ['Checking Litestream and the last restore drill…']
		};
	if (status === null)
		return {
			tone: 'neutral',
			label: 'Unknown',
			lines: ['Backup status is unavailable right now.']
		};
	return { tone: status.tone, label: status.label, lines: [status.detail] };
}

function tierLine(name: string, tier: TierFacts): string | null {
	if (tier.disks === 0) return null;
	return `${tier.disks} ${name} ${plural(tier.disks, 'disk')}, ${formatBytes(tier.freeBytes)} free of ${formatBytes(tier.sizeBytes)}`;
}

export function storageCard(storage: StorageFacts): CardState {
	const tiers = [tierLine('fast', storage.tiers.fast), tierLine('bulk', storage.tiers.bulk)].filter(
		(line): line is string => line !== null
	);
	const lines = tiers.length > 0 ? tiers : ['Everything is kept on each node’s system disk.'];
	if (storage.unhealthy.length > 0)
		return {
			tone: 'danger',
			label: `${storage.unhealthy.length} ${plural(storage.unhealthy.length, 'disk')} unavailable`,
			lines
		};
	if (storage.onboarding === 'pending') return { tone: 'warning', label: 'Not set up', lines };
	return tiers.length > 0
		? { tone: 'success', label: 'Ready', lines }
		: { tone: 'neutral', label: 'System disk only', lines };
}

export function notificationsCard(setup: SetupFacts): CardState {
	const lines = [
		setup.email
			? 'Email: sign-in links and invitations are delivered.'
			: 'Email: not set up, so sign-in links only reach the server log.',
		setup.alerts
			? 'Alerts: offline nodes and failed backups reach you.'
			: 'Alerts: no channel, so nobody hears about a failure.'
	];
	if (setup.email && setup.alerts) return { tone: 'success', label: 'Email and alerts on', lines };
	if (!setup.email && !setup.alerts) return { tone: 'warning', label: 'Not set up', lines };
	return { tone: 'warning', label: setup.email ? 'No alert channel' : 'Email not set up', lines };
}

export function organisationsCard(orgs: OrganisationFacts): CardState {
	const lines = [
		orgs.suspended > 0 ? `${orgs.suspended} suspended` : null,
		orgs.deleting > 0 ? `${orgs.deleting} scheduled for deletion` : null
	].filter((line): line is string => line !== null);
	return {
		tone: orgs.suspended + orgs.deleting > 0 ? 'info' : 'neutral',
		label: `${orgs.total} ${plural(orgs.total, 'organisation')}`,
		lines: lines.length > 0 ? lines : ['All active']
	};
}
