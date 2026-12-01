import { canAdministerPlatform, hasPermission, type Principal } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import type { CronCan, CronChoices } from './types.js';

export type { CronCan, CronChoices } from './types.js';

export function cronCan(principal: Principal): CronCan {
	return {
		create: hasPermission(principal, 'cron:create'),
		update: hasPermission(principal, 'cron:update'),
		delete: hasPermission(principal, 'cron:delete')
	};
}

const CALLABLE_ENGINES = new Set(['postgres', 'mysql', 'mariadb']);

export function cronChoices(principal: Principal): CronChoices {
	let databases: CronChoices['databases'] = [];
	try {
		databases = core.databases
			.list(principal)
			.filter((item) => CALLABLE_ENGINES.has(item.engine))
			.map((item) => ({ name: item.name, engine: item.engine }));
	} catch {
		// No database:read: the database target stays empty.
	}

	let brokers: CronChoices['brokers'] = [];
	try {
		brokers = core.brokers.list(principal).map((item) => ({ name: item.name }));
	} catch {
		// No broker:read.
	}

	const projects: CronChoices['projects'] = [];
	try {
		for (const project of core.projects.list(principal)) {
			if (
				project.runtime !== 'function' &&
				project.runtime !== 'process' &&
				project.runtime !== 'container'
			)
				continue;
			let crons: string[] = [];
			let jobs: string[] = [];
			try {
				const row = core.projects.requireRow(principal, project.slug);
				if (project.runtime === 'function')
					crons = core.functions.view(principal, row)?.triggers.crons ?? [];
				else jobs = core.jobs.list(principal, row).map((job) => job.name);
			} catch {
				// Undeployed or unreadable: the project is still offered, without crons or jobs.
			}
			projects.push({
				slug: project.slug,
				name: project.name,
				runtime: project.runtime,
				crons,
				jobs
			});
		}
	} catch {
		// No project:read.
	}

	let serviceAccounts: CronChoices['serviceAccounts'] = [];
	if (hasPermission(principal, 'serviceAccount:read')) {
		try {
			serviceAccounts = core.serviceAccounts
				.list(principal)
				.filter((account) => !account.disabled)
				.map((account) => ({ id: account.id, name: account.name }));
		} catch {
			// Run-as stays "the creator".
		}
	}

	return {
		databases,
		brokers,
		projects,
		serviceAccounts,
		platformAdmin: canAdministerPlatform(principal)
	};
}
