import { and, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import { pageOpenings, settings } from '@yoal/db';
import {
	USAGE_METRIC_MAX,
	USAGE_PAGES_WINDOW_DAYS,
	isUsagePageKey,
	usagePageKeys,
	type PageOpeningsRow,
	type PageOpeningsView,
	type Principal,
	type UsagePageCount,
	type UsagePageKey
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ForbiddenError } from './errors.ts';
import { parseJson } from './util.ts';

const SETTINGS_KEY = 'usage.pages';
const DAY_MS = 86_400_000;

const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * How often each dashboard page is opened, for the whole install (docs/USAGE-ANALYTICS.md, D527).
 *
 * The only facts kept are a UTC day, a page key from a fixed list and a number. `record` takes no
 * principal, so who opened a page cannot reach the table even by mistake.
 *
 * Openings are added up in memory and written by the maintenance sweep in one transaction, so a
 * navigation never costs a write and an idle install never writes (docs/IDLE-COST.md). The sweep
 * runs only on a confirmed primary, so a standby never writes either. A crash loses at most the
 * openings of the last minute. Reads add the unwritten part and never write it.
 */
export class PageOpeningsService {
	/** Unwritten openings: day → page → count. At most one small map per day. */
	#pending = new Map<string, Map<UsagePageKey, number>>();
	#prunedBefore: string | null = null;

	constructor(private readonly ctx: CoreContext) {}

	// ---------------------------------------------------------------- counting

	/** What somebody chose with the local switch; null while nobody has touched it. */
	choice(): boolean | null {
		const row = this.ctx.db.select().from(settings).where(eq(settings.key, SETTINGS_KEY)).get();
		const counting = parseJson<{ counting?: unknown } | null>(row?.value ?? null, null)?.counting;
		return typeof counting === 'boolean' ? counting : null;
	}

	/**
	 * Off by default, like the usage report. On while the report shares page openings, unless the
	 * local switch says otherwise; turning the report off then stops the counting too.
	 */
	counting(): boolean {
		return this.choice() ?? this.ctx.usageAnalytics.sharesPages();
	}

	/** Count one opening. Memory only. */
	record(page: UsagePageKey): void {
		if (!isUsagePageKey(page) || !this.counting()) return;
		const day = utcDay(this.ctx.now());
		let pages = this.#pending.get(day);
		if (!pages) this.#pending.set(day, (pages = new Map()));
		pages.set(page, (pages.get(page) ?? 0) + 1);
	}

	/** Write what was counted since the last flush. Returns the rows touched; 0 costs nothing. */
	flush(): number {
		if (this.#pending.size === 0) return 0;
		const rows = [...this.#pending].flatMap(([day, pages]) =>
			[...pages].map(([page, opens]) => ({ day, page, opens }))
		);
		this.ctx.db
			.insert(pageOpenings)
			.values(rows)
			.onConflictDoUpdate({
				target: [pageOpenings.day, pageOpenings.page],
				set: { opens: sql`${pageOpenings.opens} + excluded.opens` }
			})
			.run();
		// Only once they are stored: a failed write keeps them for the next sweep.
		this.#pending.clear();
		return rows.length;
	}

	/** Drop days that have left the window. Looks at the table once a day. */
	prune(): number {
		const from = this.windowStart();
		if (this.#prunedBefore === from) return 0;
		const removed = this.ctx.db.delete(pageOpenings).where(lt(pageOpenings.day, from)).returning().all().length;
		this.#prunedBefore = from;
		return removed;
	}

	// ---------------------------------------------------------------- reading

	/** The first day of the window; today is its last. */
	private windowStart(): string {
		return utcDay(this.ctx.now() - (USAGE_PAGES_WINDOW_DAYS - 1) * DAY_MS);
	}

	/** Every opened page over the window, written or not, most opened first. */
	private rows(): { since: string | null; pages: PageOpeningsRow[] } {
		const from = this.windowStart();
		const stored = this.ctx.db
			.select()
			.from(pageOpenings)
			// A release that was rolled back may have stored keys this one does not know.
			.where(and(gte(pageOpenings.day, from), inArray(pageOpenings.page, [...usagePageKeys])))
			.all();
		const byPage = new Map<UsagePageKey, { opens: number; days: Set<string> }>();
		let since: string | null = null;
		const add = (day: string, page: UsagePageKey, opens: number) => {
			if (day < from || opens <= 0) return;
			const total = byPage.get(page) ?? { opens: 0, days: new Set<string>() };
			total.opens += opens;
			total.days.add(day);
			byPage.set(page, total);
			if (since === null || day < since) since = day;
		};
		for (const row of stored) add(row.day, row.page as UsagePageKey, row.opens);
		for (const [day, pages] of this.#pending) for (const [page, opens] of pages) add(day, page, opens);
		return {
			since,
			pages: [...byPage]
				.map(([page, { opens, days }]) => ({
					page,
					opens: Math.min(opens, USAGE_METRIC_MAX),
					days: days.size
				}))
				.sort((a, b) => b.opens - a.opens || b.days - a.days || a.page.localeCompare(b.page))
		};
	}

	/** The `pages` block of the daily report. */
	totals(): Partial<Record<UsagePageKey, UsagePageCount>> {
		return Object.fromEntries(
			this.rows().pages.map(({ page, opens, days }) => [page, { opens30d: opens, days30d: days }])
		);
	}

	view(principal: Principal): PageOpeningsView {
		if (!this.ctx.platformIam.canView(principal))
			throw new ForbiddenError('Only a platform admin can see which pages are opened.');
		return { counting: this.counting(), windowDays: USAGE_PAGES_WINDOW_DAYS, ...this.rows() };
	}

	// ---------------------------------------------------------------- the switch and the button

	private assertWrite(principal: Principal): void {
		if (!this.ctx.platformIam.canAdminister(principal)) throw new ForbiddenError('platform:settings');
	}

	/** Turn counting on or off. What was counted so far stays until it is cleared or ages out. */
	setCounting(principal: Principal, counting: boolean): void {
		this.assertWrite(principal);
		const now = this.ctx.now();
		const value = JSON.stringify({ counting });
		this.ctx.db
			.insert(settings)
			.values({ key: SETTINGS_KEY, value, updatedAt: now })
			.onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now } })
			.run();
		this.ctx.audit.record({
			principal,
			action: 'usage.pages.update',
			resource: 'usage',
			args: { counting },
			result: 'ok'
		});
	}

	/** Forget the local switch, so counting follows the report again. */
	followReport(): void {
		this.ctx.db.delete(settings).where(eq(settings.key, SETTINGS_KEY)).run();
	}

	/** Delete every count, written or not. */
	clear(principal: Principal): void {
		this.assertWrite(principal);
		this.ctx.db.delete(pageOpenings).run();
		this.#pending.clear();
		this.ctx.audit.record({
			principal,
			action: 'usage.pages.clear',
			resource: 'usage',
			args: {},
			result: 'ok'
		});
	}
}
