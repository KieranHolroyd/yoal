import type { Component } from 'svelte';
import BellIcon from '@lucide/svelte/icons/bell';
import BoxesIcon from '@lucide/svelte/icons/boxes';
import CircleArrowUpIcon from '@lucide/svelte/icons/circle-arrow-up';
import CloudUploadIcon from '@lucide/svelte/icons/cloud-upload';
import DatabaseIcon from '@lucide/svelte/icons/database';
import FlaskConicalIcon from '@lucide/svelte/icons/flask-conical';
import HammerIcon from '@lucide/svelte/icons/hammer';
import HardDriveIcon from '@lucide/svelte/icons/hard-drive';
import HistoryIcon from '@lucide/svelte/icons/clock-arrow-up';
import LayersIcon from '@lucide/svelte/icons/layers';
import RocketIcon from '@lucide/svelte/icons/rocket';
import ServerIcon from '@lucide/svelte/icons/server';
import SettingsIcon from '@lucide/svelte/icons/settings';
import ShieldIcon from '@lucide/svelte/icons/shield';
import SquareTerminalIcon from '@lucide/svelte/icons/square-terminal';
import WorkflowIcon from '@lucide/svelte/icons/workflow';
import ArchiveRestoreIcon from '@lucide/svelte/icons/archive-x';
import type {
	ActivitySource,
	ActivityStatus,
	ActivityView,
	NotificationSeverity
} from '@yoal/contracts';
import type { Tone } from '#lib/status.js';

/** Presentation shared by the bell, the panel, `/activity`, `/notifications` and live toasts. */

export const sourceInfo: Record<
	ActivitySource | 'local',
	{ label: string; icon: Component<{ class?: string }> }
> = {
	operation: { label: 'Mass action', icon: LayersIcon },
	flow: { label: 'Workflow', icon: WorkflowIcon },
	build: { label: 'Build', icon: HammerIcon },
	deployment: { label: 'Deployment', icon: RocketIcon },
	pipeline: { label: 'Pipeline', icon: WorkflowIcon },
	backup: { label: 'Backup', icon: DatabaseIcon },
	restore: { label: 'Restore', icon: ArchiveRestoreIcon },
	'self-update': { label: 'Yoal update', icon: CircleArrowUpIcon },
	'node-update': { label: 'Node update', icon: ServerIcon },
	'node-drain': { label: 'Node drain', icon: ServerIcon },
	'node-join': { label: 'Machine join', icon: ServerIcon },
	disk: { label: 'Disk', icon: HardDriveIcon },
	pool: { label: 'Disk pool', icon: LayersIcon },
	kubernetes: { label: 'Kubernetes', icon: BoxesIcon },
	'platform-config': { label: 'Platform settings', icon: SettingsIcon },
	drill: { label: 'Drill', icon: FlaskConicalIcon },
	database: { label: 'Database', icon: DatabaseIcon },
	'cloud-shell': { label: 'Cloud shell', icon: SquareTerminalIcon },
	system: { label: 'System', icon: BoxesIcon },
	local: { label: 'In this browser', icon: CloudUploadIcon }
};

export const topicIcon = (topic: string): Component<{ class?: string }> => {
	if (topic.startsWith('activity.')) return HistoryIcon;
	if (topic.startsWith('deployment.') || topic.startsWith('pipeline.')) return RocketIcon;
	if (topic.startsWith('backup.') || topic.startsWith('database.')) return DatabaseIcon;
	if (topic.startsWith('update.')) return CircleArrowUpIcon;
	if (topic.startsWith('node.')) return ServerIcon;
	if (topic.startsWith('access.') || topic.startsWith('org.')) return ShieldIcon;
	return BellIcon;
};

export const severityTone: Record<NotificationSeverity, Tone> = {
	info: 'info',
	success: 'success',
	warning: 'warning',
	critical: 'danger'
};

export const statusTone: Record<ActivityStatus, Tone> = {
	queued: 'neutral',
	running: 'info',
	waiting: 'warning',
	succeeded: 'success',
	partial: 'warning',
	failed: 'danger',
	cancelled: 'neutral'
};

export const statusLabel: Record<ActivityStatus, string> = {
	queued: 'Queued',
	running: 'Running',
	waiting: 'Waiting',
	succeeded: 'Succeeded',
	partial: 'Partly failed',
	failed: 'Failed',
	cancelled: 'Cancelled'
};

/** Tailwind text/background classes per tone, for dots, rings and icon tiles. */
export const toneClass: Record<Tone, { dot: string; tile: string; text: string; bar: string }> = {
	success: {
		dot: 'bg-success',
		tile: 'bg-success/10 text-success ring-success/20',
		text: 'text-success',
		bar: 'bg-success'
	},
	warning: {
		dot: 'bg-warning',
		tile: 'bg-warning/10 text-warning ring-warning/20',
		text: 'text-warning',
		bar: 'bg-warning'
	},
	danger: {
		dot: 'bg-destructive',
		tile: 'bg-destructive/10 text-destructive ring-destructive/20',
		text: 'text-destructive',
		bar: 'bg-destructive'
	},
	info: {
		dot: 'bg-info',
		tile: 'bg-info/10 text-info ring-info/20',
		text: 'text-info',
		bar: 'bg-info'
	},
	brand: {
		dot: 'bg-brand',
		tile: 'bg-brand/10 text-brand ring-brand/20',
		text: 'text-brand',
		bar: 'bg-brand'
	},
	neutral: {
		dot: 'bg-muted-foreground/50',
		tile: 'bg-muted text-muted-foreground ring-border',
		text: 'text-muted-foreground',
		bar: 'bg-muted-foreground/60'
	}
};

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

/** "just now", "4 min ago", "3 h ago", "yesterday", "12 Dec". */
export function ago(iso: string | null | undefined, now = Date.now()): string {
	if (!iso) return '';
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return '';
	const diff = now - at;
	if (diff < 45_000) return 'just now';
	if (diff < hour) return `${Math.max(1, Math.round(diff / minute))} min ago`;
	if (diff < day) return `${Math.round(diff / hour)} h ago`;
	if (diff < 2 * day) return 'yesterday';
	return new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** "45s", "3m 05s", "1h 20m". */
export function duration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return '—';
	const total = Math.floor(ms / 1000);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
	if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
	return `${s}s`;
}

/** Time the work has taken so far (or took). */
export function elapsed(
	activity: Pick<ActivityView, 'startedAt' | 'createdAt' | 'finishedAt'>,
	now = Date.now()
): string {
	const start = Date.parse(activity.startedAt ?? activity.createdAt);
	const end = activity.finishedAt ? Date.parse(activity.finishedAt) : now;
	return duration(end - start);
}

/** "about 2 min left" from the server's estimate. */
export function remaining(etaAt: string | null, now = Date.now()): string | null {
	if (!etaAt) return null;
	const left = Date.parse(etaAt) - now;
	if (!Number.isFinite(left) || left <= 0) return 'finishing';
	if (left < minute) return 'under a minute left';
	if (left < hour) return `about ${Math.round(left / minute)} min left`;
	return `about ${Math.round(left / hour)} h left`;
}

/** Percent done, when the source counts items or steps. */
export function percent(
	activity: Pick<ActivityView, 'progress' | 'steps' | 'status'>
): number | null {
	if (activity.status === 'succeeded') return 100;
	if (activity.progress && activity.progress.total > 0)
		return Math.min(100, Math.round((activity.progress.done / activity.progress.total) * 100));
	if (activity.steps && activity.steps.length > 0) {
		const done = activity.steps.filter(
			(step) => step.state === 'done' || step.state === 'skipped'
		).length;
		const running = activity.steps.some((step) => step.state === 'running') ? 0.5 : 0;
		return Math.min(99, Math.round(((done + running) / activity.steps.length) * 100));
	}
	return null;
}

/** One line under a job's title: progress, current message, time left. */
export function activitySummary(activity: ActivityView, now = Date.now()): string {
	const parts: string[] = [];
	if (activity.progress && activity.progress.total > 0)
		parts.push(
			`${activity.progress.done} of ${activity.progress.total}${activity.progress.failed ? ` · ${activity.progress.failed} failed` : ''}`
		);
	const current = activity.steps?.find((step) => step.state === 'running');
	if (activity.message) parts.push(activity.message);
	else if (current) parts.push(current.label);
	const left = activity.status === 'running' ? remaining(activity.etaAt, now) : null;
	if (left) parts.push(left);
	return parts.join(' · ') || statusLabel[activity.status];
}

/** Notifications grouped by day for lists: Today, Yesterday, then dates. */
export function dayLabel(iso: string, now = Date.now()): string {
	const date = new Date(iso);
	const today = new Date(now);
	const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
	const at = date.getTime();
	if (at >= startOfToday) return 'Today';
	if (at >= startOfToday - day) return 'Yesterday';
	if (at >= startOfToday - 6 * day) return date.toLocaleDateString(undefined, { weekday: 'long' });
	return date.toLocaleDateString(undefined, {
		day: 'numeric',
		month: 'long',
		year: today.getFullYear() === date.getFullYear() ? undefined : 'numeric'
	});
}
