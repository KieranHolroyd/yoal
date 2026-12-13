import type { NoticeView, Principal } from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import type { InboxBus } from './bus.ts';

/** A standing condition: computed for each reader, never stored (docs/NOTIFICATIONS.md §4). */
export type NoticeProvider = (principal: Principal) => NoticeView | null | Promise<NoticeView | null>;

/**
 * Notices: conditions that need attention until they clear. Providers are registered by the
 * owning service (org lifecycle, storage, What's new) or by the control plane for host-level
 * facts (shared-domain mode, the self-updater). A dismissible notice stays hidden for a person
 * until its `version` changes.
 */
export class NoticeService {
	readonly #providers = new Map<string, NoticeProvider>();

	constructor(
		private readonly ctx: CoreContext,
		private readonly bus: InboxBus,
	) {}

	register(id: string, provider: NoticeProvider): void {
		this.#providers.set(id, provider);
	}

	/** Tell open streams to recompute notices (after a decision that clears one). */
	changed(orgId: string | null = null): void {
		this.bus.publish({ kind: 'notices', orgId });
	}

	async forPrincipal(principal: Principal): Promise<NoticeView[]> {
		const results = await Promise.all(
			[...this.#providers.entries()].map(async ([id, provider]) => {
				try {
					return await provider(principal);
				} catch (error) {
					console.error(`[inbox] notice ${id} failed:`, (error as Error).message);
					return null;
				}
			}),
		);
		const notices = results.filter((notice): notice is NoticeView => notice !== null);
		if (notices.length === 0) return [];
		const dismissed = new Map(
			this.ctx.sqlite
				.query<{ notification_id: string; notice_version: string | null }, [string]>(
					"SELECT notification_id, notice_version FROM notification_receipts WHERE user_id = ? AND notification_id LIKE 'notice:%' AND archived_at IS NOT NULL",
				)
				.all(principal.userId)
				.map((row) => [row.notification_id.slice('notice:'.length), row.notice_version]),
		);
		const order = { critical: 0, warning: 1, info: 2, success: 3 } as const;
		return notices
			.filter((notice) => !(notice.dismissible && dismissed.get(notice.id) === notice.version))
			.sort((a, b) => order[a.severity] - order[b.severity]);
	}

	dismiss(principal: Principal, id: string, version: string): void {
		const now = this.ctx.now();
		this.ctx.sqlite.run(
			`INSERT INTO notification_receipts (notification_id, user_id, read_at, archived_at, notice_version, updated_at) VALUES (?, ?, ?, ?, ?, ?)
			 ON CONFLICT (notification_id, user_id) DO UPDATE SET archived_at = excluded.archived_at, notice_version = excluded.notice_version, updated_at = excluded.updated_at`,
			[`notice:${id}`, principal.userId, now, now, version.slice(0, 120), now],
		);
		this.bus.publish({ kind: 'notices', orgId: principal.orgId });
	}

	restore(principal: Principal, id: string): void {
		this.ctx.sqlite.run('DELETE FROM notification_receipts WHERE notification_id = ? AND user_id = ?', [`notice:${id}`, principal.userId]);
		this.bus.publish({ kind: 'notices', orgId: principal.orgId });
	}
}
