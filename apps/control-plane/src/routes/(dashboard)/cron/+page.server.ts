import type { CronScheduleView, ScheduleOverviewItem } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { cronCan } from './_lib/choices.server.js';
import type { PageServerLoad } from './$types';

/** Cron schedules (docs/CRON.md). Every check lives in `core.cron`. */
export const load: PageServerLoad = ({ locals, url }) => {
	const principal = locals.principal!;
	const view = url.searchParams.get('view') === 'all' ? ('all' as const) : ('schedules' as const);

	let schedules: CronScheduleView[] = [];
	let denied = false;
	try {
		schedules = core.cron.list(principal);
	} catch {
		denied = true;
	}

	// Every timetable the viewer can read: cron schedules, jobs, function crons, pipelines, backups.
	let overview: ScheduleOverviewItem[] = [];
	if (view === 'all') {
		try {
			overview = core.cron.overview(principal);
		} catch {
			overview = [];
		}
	}

	return { view, denied, enabled: features.CRON, schedules, overview, can: cronCan(principal) };
};
