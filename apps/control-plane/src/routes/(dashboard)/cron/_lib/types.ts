/** Shared by the cron pages' server loads and their components (docs/CRON.md §7). */

/** What the viewer may do with cron schedules (docs/CRON.md §5). */
export interface CronCan {
	create: boolean;
	update: boolean;
	delete: boolean;
}

/** Targets the schedule form offers, limited to what this viewer can read. */
export interface CronChoices {
	databases: Array<{ name: string; engine: string }>;
	brokers: Array<{ name: string }>;
	/** Process, container and function projects; functions list their declared crons, apps their jobs. */
	projects: Array<{ slug: string; name: string; runtime: string; crons: string[]; jobs: string[] }>;
	serviceAccounts: Array<{ id: string; name: string }>;
	/** Only platform admins may let an `http` schedule reach private networks (D284). */
	platformAdmin: boolean;
}
