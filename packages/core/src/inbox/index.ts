import type { InboxSnapshot, NoticeView, Principal } from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { ActivityService } from './activities.ts';
import { InboxBus } from './bus.ts';
import { NoticeService } from './notices.ts';
import { NotificationService } from './notifications.ts';

export { ActivityService, type ActivityBroadcast, type ActivitySourceHandler } from './activities.ts';
export { InboxBus, type InboxBusEvent, type InboxBusMessage } from './bus.ts';
export { NoticeService, type NoticeProvider } from './notices.ts';
export { NotificationService, inQuietHours, localClock, safeHref, type InboxDelivery } from './notifications.ts';

/**
 * The notification centre's facade (docs/NOTIFICATIONS.md). `ctx.inbox.activities`,
 * `.notifications` and `.notices` are the three record kinds; `snapshot` is what the bell loads
 * first and what a reconnecting stream resyncs from.
 */
export class InboxService {
	readonly bus = new InboxBus();
	readonly notifications: NotificationService;
	readonly activities: ActivityService;
	readonly notices: NoticeService;

	constructor(private readonly ctx: CoreContext) {
		this.notifications = new NotificationService(ctx, this.bus);
		this.activities = new ActivityService(ctx, this.bus, this.notifications);
		this.notices = new NoticeService(ctx, this.bus);
	}

	async snapshot(principal: Principal): Promise<InboxSnapshot> {
		const cursor = this.bus.cursor;
		const list = this.notifications.list(principal, { filter: 'inbox', limit: 30 });
		return {
			unread: list.unread,
			notifications: list.notifications,
			notices: await this.notices.forPrincipal(principal),
			activities: this.activities.overview(principal),
			cursor,
			serverTime: new Date(this.ctx.now()).toISOString(),
		};
	}

	/** Maintenance: lost activities, retention. Runs from the maintenance loop. */
	sweep(): void {
		try {
			const historyDays = this.ctx.policies?.get().operationHistoryDays ?? 30;
			this.activities.sweep(historyDays);
			this.notifications.sweep();
		} catch (error) {
			console.error('[inbox] sweep failed:', (error as Error).message);
		}
	}

	/** Core's own standing conditions; the control plane registers host-level ones. */
	registerCoreNotices(): void {
		const ctx = this.ctx;
		this.notices.register('org-status', (principal): NoticeView | null => {
			const state = ctx.orgs?.view(principal.orgId);
			if (!state || (state.status !== 'suspended' && state.status !== 'deleting')) return null;
			const name = (() => {
				try {
					return ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM organization WHERE id = ?').get(principal.orgId)?.name ?? 'This organisation';
				} catch {
					return 'This organisation';
				}
			})();
			if (state.status === 'deleting')
				return {
					id: 'org-status',
					severity: 'critical',
					title: `${name} is scheduled for deletion`,
					body: `It is read-only and its sites and apps are stopped. Everything is deleted for good${state.purgeAt ? ` on ${new Date(state.purgeAt).toUTCString()}` : ''}. An owner can cancel this in Settings → General.`,
					href: '/settings',
					actionLabel: 'Open settings',
					presentation: 'banner',
					hideOn: [],
					dismissible: false,
					version: `deleting:${state.purgeAt ?? ''}`,
				};
			return {
				id: 'org-status',
				severity: 'critical',
				title: `${name} is suspended`,
				body: `The platform operator suspended this organisation${state.suspendedReason ? `: “${state.suspendedReason}”` : ''}. It is read-only, and its sites and apps are stopped until it is unsuspended. Your data is kept, and you can still export your configuration.`,
				href: null,
				actionLabel: null,
				presentation: 'banner',
				hideOn: [],
				dismissible: false,
				version: `suspended:${state.suspendedAt ?? ''}`,
			};
		});
		this.notices.register('storage-onboarding', (principal): NoticeView | null => {
			if (!ctx.platformIam?.can(principal, 'platform:storage')) return null;
			if (ctx.disks?.onboardingState() !== 'pending') return null;
			return {
				id: 'storage-onboarding',
				severity: 'warning',
				title: 'Set up storage',
				body: "Choose where databases, object storage, app volumes and builds live before you deploy: pool your disks and network shares, or keep everything on each node's system disk.",
				href: '/settings/storage?onboarding=1',
				actionLabel: 'Open storage setup',
				presentation: 'inbox',
				hideOn: ['/settings/storage'],
				dismissible: true,
				version: 'pending',
			};
		});
		this.notices.register('usage-reporting-failing', (principal): NoticeView | null =>
			ctx.usageAnalytics?.failureNotice(principal) ?? null,
		);
		this.notices.register('whats-new', (principal): NoticeView | null => {
			if (!ctx.platformIam?.canAdminister(principal)) return null;
			const summary = ctx.whatsNew?.summary(principal);
			if (!summary || summary.pending === 0) return null;
			const decisions = summary.attention;
			return {
				id: 'whats-new',
				severity: decisions > 0 ? 'warning' : 'info',
				title: `What’s new in Yoal ${summary.currentVersion}`,
				body: `${summary.pending} ${summary.pending === 1 ? 'change' : 'changes'} since you last reviewed.${
					decisions > 0 ? ` ${decisions === 1 ? 'One of them needs your decision' : `${decisions} of them need your decision`} before it applies.` : ''
				}`,
				href: '/whats-new',
				actionLabel: 'Review what’s new',
				presentation: 'inbox',
				hideOn: ['/whats-new'],
				// Consent items must be decided, not hidden.
				dismissible: decisions === 0,
				version: `${summary.currentVersion}:${summary.pending}`,
				count: summary.pending,
			};
		});
	}
}
