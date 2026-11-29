import { error, fail } from '@sveltejs/kit';
import { ORG_PURGE_ABANDON_DAYS, type OrgQuota } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { failStatus, formString, toFormFailure } from '../../_lib/errors.js';
import type { Actions, PageServerLoad } from './$types';

/**
 * Settings → Organisations (docs/ORGANISATIONS.md O11): every org on the install for a platform
 * admin, with suspend, cancel-deletion and purge, the org-creation policy, and the quota template
 * new orgs start on. `?org=<id>` opens one org's members and quotas.
 */

/** The quota fields this page edits: the ones that bound how much of the fleet one tenant takes. */
const QUOTA_FIELDS = [
	{ key: 'projects', label: 'Projects', unit: '' },
	{ key: 'databases', label: 'Databases', unit: '' },
	{ key: 'storageInstances', label: 'Storage instances', unit: '' },
	{ key: 'workloadMemoryMb', label: 'Reserved memory', unit: 'MB' },
	{ key: 'buildsPerDay', label: 'Builds per day', unit: '' },
	{ key: 'previews', label: 'Concurrent previews', unit: '' }
] as const satisfies ReadonlyArray<{ key: keyof OrgQuota; label: string; unit: string }>;

function requireOrgAdmin(locals: App.Locals) {
	const principal = locals.principal!;
	if (!core.ctx.platformIam.allows(principal, 'platform:orgs'))
		error(403, 'Organisations are managed by platform admins.');
	return principal;
}

export const load: PageServerLoad = ({ locals, url }) => {
	const principal = requireOrgAdmin(locals);
	const policies = core.policies.get();
	const selectedId = url.searchParams.get('org');
	let selected: (ReturnType<typeof core.orgs.platformDetail> & { quotas: OrgQuota | null }) | null =
		null;
	if (selectedId) {
		try {
			const detail = core.orgs.platformDetail(principal, selectedId);
			selected = {
				...detail,
				quotas: detail.status === 'purged' ? null : core.ctx.quota.getConfigured(selectedId)
			};
		} catch {
			selected = null;
		}
	}
	return {
		orgs: core.orgs.platformList(principal),
		selected,
		currentOrgId: principal.orgId,
		policy: {
			selfService: policies.orgSelfService,
			maxOwnedPerUser: policies.orgMaxOwnedPerUser,
			defaultQuotas: core.ctx.quota.defaultTemplate() as Partial<Record<string, number>>
		},
		quotaFields: QUOTA_FIELDS,
		canSetQuotas: core.ctx.platformIam.allows(principal, 'platform:quotas'),
		trashDays: policies.trashDays,
		abandonDays: ORG_PURGE_ABANDON_DAYS
	};
};

/** Read the quota inputs: blank means "no limit in the template" / "unlimited" (-1) for an org. */
function quotaInput(data: FormData, blank: 'omit' | 'unlimited'): Record<string, number> {
	const out: Record<string, number> = {};
	for (const field of QUOTA_FIELDS) {
		const raw = String(data.get(field.key) ?? '').trim();
		if (raw === '') {
			if (blank === 'unlimited') out[field.key] = -1;
			continue;
		}
		const value = Number(raw);
		if (!Number.isInteger(value) || value < -1)
			throw new Error(`${field.label} must be a whole number, or blank for no limit.`);
		out[field.key] = value;
	}
	return out;
}

function run(action: () => unknown, success: string) {
	return Promise.resolve()
		.then(action)
		.then(() => ({ success }))
		.catch((cause) => fail(failStatus(cause), toFormFailure(cause)));
}

export const actions: Actions = {
	suspend: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		return run(
			() =>
				core.orgs.suspend(principal, formString(data, 'orgId'), {
					reason: formString(data, 'reason')
				}),
			'Organisation suspended.'
		);
	},
	unsuspend: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		return run(
			() => core.orgs.unsuspend(principal, formString(data, 'orgId')),
			'Organisation unsuspended.'
		);
	},
	restore: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		return run(
			() => core.orgs.restore(principal, formString(data, 'orgId')),
			'Deletion cancelled.'
		);
	},
	finish: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		return run(
			() => core.orgs.purgeNow(principal, formString(data, 'orgId'), { finish: true }),
			'Purge finished.'
		);
	},
	purge: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		return run(() => core.orgs.purgeNow(principal, formString(data, 'orgId')), 'Purge started.');
	},
	policy: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		try {
			const maxOwned = Number(formString(data, 'maxOwnedPerUser'));
			core.policies.update(principal, {
				orgSelfService: data.get('selfService') === 'on',
				orgMaxOwnedPerUser: maxOwned
			});
			if (core.ctx.platformIam.allows(principal, 'platform:quotas'))
				core.ctx.quota.setDefaultTemplate(quotaInput(data, 'omit'));
			core.ctx.audit.record({
				principal,
				action: 'org.policy',
				resource: 'platform',
				args: { selfService: data.get('selfService') === 'on', maxOwned },
				result: 'ok'
			});
			return { success: 'Organisation policy saved.' };
		} catch (cause) {
			if (cause instanceof Error && !('code' in cause))
				return fail(400, { message: cause.message });
			return fail(failStatus(cause), toFormFailure(cause));
		}
	},
	quotas: async ({ request, locals }) => {
		const principal = requireOrgAdmin(locals);
		const data = await request.formData();
		try {
			core.orgs.setQuotas(principal, formString(data, 'orgId'), quotaInput(data, 'unlimited'));
			return { success: 'Quotas saved.' };
		} catch (cause) {
			if (cause instanceof Error && !('code' in cause))
				return fail(400, { message: cause.message });
			return fail(failStatus(cause), toFormFailure(cause));
		}
	}
};
