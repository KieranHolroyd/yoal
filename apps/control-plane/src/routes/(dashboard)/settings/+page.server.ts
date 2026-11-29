import { fail, redirect } from '@sveltejs/kit';
import {
	destructivePermissions,
	isGuestPrincipal,
	statements,
	type Permission
} from '@yoal/contracts';
import { renameOrganization } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { switchSessionTo } from '#lib/server/orgs.js';
import { failStatus, formString, toFormFailure } from '../_lib/errors.js';
import { RESOURCE_LABELS } from './_lib/resources.js';
import type { Actions, PageServerLoad } from './$types';

function iso(value: unknown): string | null {
	if (value instanceof Date) return value.toISOString();
	if (typeof value === 'string' && value.length > 0) return value;
	if (typeof value === 'number') return new Date(value).toISOString();
	return null;
}

/**
 * Settings → General: the organisation, a glance at its people, and the full permission table
 * for the viewer's role (the page "View your role" links point at). API keys moved to their own
 * section (Settings → API keys).
 */
export const load: PageServerLoad = ({ locals }) => {
	const principal = locals.principal!;

	let org: { id: string; name: string; slug: string; createdAt: string } | null = null;
	let members: Array<{ userId: string; role: string; name: string }> = [];
	try {
		org = core.ctx.sqlite
			.query<{ id: string; name: string; slug: string; createdAt: string }, [string]>(
				'SELECT id, name, slug, createdAt FROM organization WHERE id = ?'
			)
			.get(principal.orgId);
		members = core.ctx.sqlite
			.query<{ userId: string; role: string; name: string }, [string]>(
				`SELECT m.userId AS userId, m.role AS role, u.name AS name
				 FROM member m LEFT JOIN user u ON u.id = m.userId
				 WHERE m.organizationId = ?
				 ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'deployer' THEN 2 ELSE 3 END, u.name ASC`
			)
			.all(principal.orgId)
			.map((row) => ({ userId: row.userId, role: row.role, name: row.name || row.userId }));
	} catch {
		// Auth tables may not exist during first boot; the page still renders.
	}
	// Guests are project-only (IAM.md §8.2): the org people list is empty for them. Their access is
	// on each project's Access tab and "Your access" below.
	if (isGuestPrincipal(principal)) members = [];

	const destructive = new Set<string>(destructivePermissions);
	const access = Object.entries(statements).map(([resource, actions]) => ({
		resource,
		label: RESOURCE_LABELS[resource] ?? resource,
		actions: actions.map((action) => {
			const permission = `${resource}:${action}` as Permission;
			return {
				action,
				held: principal.permissions.has(permission),
				destructive: destructive.has(permission)
			};
		})
	}));

	return {
		org: org
			? { ...org, createdAt: iso(org.createdAt) }
			: { id: principal.orgId, name: 'Personal', slug: null, createdAt: null },
		members,
		access,
		heldCount: principal.permissions.size,
		totalCount: access.reduce((sum, group) => sum + group.actions.length, 0),
		platformAdmin: core.ctx.platformIam.canAdminister(principal),
		/** Only an org manager (`org:update`) may rename the org. */
		canRename: core.ctx.iam.can(principal, 'org:update', { type: 'org' }),
		/** Lifecycle (docs/ORGANISATIONS.md O6–O8): leave, hand over, delete or cancel a deletion. */
		lifecycle: (() => {
			const owners = members.filter((member) => member.role === 'owner').length;
			// From the member row, not the engine: a deleting org is read-only to IAM, and its owner
			// must still be offered "Cancel deletion".
			const isOwner = members.some(
				(member) => member.userId === principal.userId && member.role === 'owner'
			);
			return {
				state: core.orgs.view(principal.orgId),
				isOwner,
				canLeave: principal.credential === 'session' && !(isOwner && owners <= 1),
				canTransfer: isOwner && core.ctx.iam.can(principal, 'org:transfer', { type: 'org' }),
				canDelete: isOwner && core.ctx.iam.can(principal, 'org:delete', { type: 'org' }),
				transferTo: isOwner
					? members
							.filter((member) => member.userId !== principal.userId && member.role !== 'guest')
							.map((member) => ({ userId: member.userId, name: member.name, role: member.role }))
					: []
			};
		})()
	};
};

export const actions: Actions = {
	leave: async ({ request, locals }) => {
		try {
			const result = core.orgs.leave(locals.principal!);
			await switchSessionTo(result.nextOrgId, request.headers);
		} catch (cause) {
			return fail(failStatus(cause), toFormFailure(cause));
		}
		redirect(303, '/overview');
	},
	transfer: async ({ request, locals }) => {
		const data = await request.formData();
		try {
			core.orgs.transfer(locals.principal!, { userId: formString(data, 'userId') });
			return { success: 'Ownership transferred. You are now an admin.' };
		} catch (cause) {
			return fail(failStatus(cause), toFormFailure(cause));
		}
	},
	deleteOrg: async ({ request, locals }) => {
		const data = await request.formData();
		try {
			core.orgs.requestDelete(locals.principal!, { confirmSlug: formString(data, 'confirmSlug') });
			return { success: 'The organisation is scheduled for deletion.' };
		} catch (cause) {
			return fail(failStatus(cause), toFormFailure(cause));
		}
	},
	restoreOrg: async ({ locals }) => {
		const principal = locals.principal!;
		try {
			core.orgs.restore(principal, principal.orgId);
			return { success: 'Deletion cancelled.' };
		} catch (cause) {
			return fail(failStatus(cause), toFormFailure(cause));
		}
	},
	rename: async ({ request, locals }) => {
		const principal = locals.principal!;
		const data = await request.formData();
		const input = { name: formString(data, 'name'), slug: formString(data, 'slug') };
		try {
			const saved = renameOrganization(core.ctx.sqlite, principal, input);
			core.ctx.audit.record({
				principal,
				action: 'org.rename',
				resource: 'organization',
				resourceId: principal.orgId,
				args: saved,
				result: 'ok'
			});
			return { success: 'Organisation renamed.' };
		} catch (cause) {
			return fail(failStatus(cause), toFormFailure(cause));
		}
	}
};
