import { z } from 'zod';

/**
 * Organisation lifecycle (docs/ORGANISATIONS.md). Better Auth owns the `organization` and `member`
 * rows; Yoal owns their lifecycle in `org_state`, so creation, leaving, ownership transfer,
 * deletion, suspension and purge all go through Yoal routes with Yoal's policy, slug rules and audit.
 */

/** `purged` is a tombstone: the org is gone and its slug stays reserved (O9, O14). */
export const orgStatuses = ['active', 'suspended', 'deleting', 'purged'] as const;
export type OrgStatus = (typeof orgStatuses)[number];

/** How an org came to exist. Orgs created before 0148 have no value. */
export const orgCreatedVia = ['setup', 'open-signup', 'self-service', 'platform'] as const;
export type OrgCreatedVia = (typeof orgCreatedVia)[number];

export const orgCreateSchema = z
	.object({
		name: z.string().trim().min(1).max(64),
		/** Derived from the name when omitted; a suffix is added when it is taken. */
		slug: z.string().trim().toLowerCase().min(2).max(48).optional(),
		/**
		 * Platform admins only: create the org for someone else. Yoal invites this address as owner
		 * and the admin is not added as a member.
		 */
		ownerEmail: z.string().trim().toLowerCase().email().max(320).optional(),
	})
	.strict();
export type OrgCreateInput = z.input<typeof orgCreateSchema>;

export const orgTransferSchema = z.object({ userId: z.string().trim().min(1).max(200) }).strict();
export const orgDeleteSchema = z.object({ confirmSlug: z.string().trim().min(1).max(48) }).strict();
export const orgSuspendSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();

export interface OrgStateView {
	orgId: string;
	status: OrgStatus;
	createdVia: OrgCreatedVia | null;
	suspendedAt: string | null;
	suspendedReason: string | null;
	deleteRequestedAt: string | null;
	/** When a `deleting` org is purged. */
	purgeAt: string | null;
	purgeStartedAt: string | null;
}

export interface OrgCreated {
	id: string;
	name: string;
	slug: string;
	/** The owner invitation, when a platform admin created the org for someone else. */
	invitation: { id: string; email: string } | null;
}

/** Whether the caller may create an organisation right now, and why not. */
export interface OrgCreationAllowance {
	allowed: boolean;
	reason: string | null;
	/** Orgs the caller owns, and the self-service ceiling (null for platform admins). */
	owned: number;
	limit: number | null;
}

/** What a purge still waits for or could not do, shown on the platform Organisations page. */
export interface OrgPurgeReport {
	waitingFor: Array<{ kind: string; name: string }>;
	errors: Array<{ step: string; message: string }>;
}

/** One row of Settings → Platform → Organisations (O11). */
export interface PlatformOrgView {
	id: string;
	name: string;
	slug: string;
	status: OrgStatus;
	createdAt: string | null;
	createdVia: OrgCreatedVia | null;
	owners: Array<{ userId: string; email: string | null; name: string | null }>;
	/** An owner invitation that has not been accepted (a platform-created org). */
	pendingOwnerEmail: string | null;
	members: number;
	projects: number;
	databases: number;
	storageInstances: number;
	suspendedReason: string | null;
	purgeAt: string | null;
	purgeReport: OrgPurgeReport | null;
}

export interface PlatformOrgDetail extends PlatformOrgView {
	memberList: Array<{ userId: string; email: string | null; name: string | null; role: string; joinedAt: string | null }>;
}
