import {
	orgCreateSchema,
	orgDeleteSchema,
	orgSuspendSchema,
	orgTransferSchema,
	permissionCatalog,
	permissionsWithRisk,
	type OrgCreated,
	type OrgCreatedVia,
	type OrgCreationAllowance,
	ORG_PURGE_ABANDON_DAYS,
	type OrgPurgeItem,
	type OrgPurgeReport,
	type OrgStateView,
	type OrgStatus,
	type Permission,
	type PlatformOrgDetail,
	type PlatformOrgView,
	type Principal,
} from '@yoal/contracts';
import { eq } from 'drizzle-orm';
import { projects as projectsTable } from '@yoal/db';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, ForbiddenError, NotFoundError, ValidationError } from './errors.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import { membershipIn, normaliseOrgName, orgSlugProblem } from './orgs.ts';
import type { ProjectRow } from './projects.ts';
import { newId } from './util.ts';
import { ORG_PURGE_CHILD_TABLES, ORG_PURGE_TABLES } from './org-purge-manifest.ts';

/**
 * The organisation lifecycle (docs/ORGANISATIONS.md O4–O10): create, leave, transfer, delete,
 * restore, suspend and purge. Better Auth owns the `organization`/`member`/`invitation` rows and
 * Yoal writes them directly here, as `ensurePersonalOrg` always has; its own lifecycle endpoints
 * are closed (O1). Yoal's state for each org is one `org_state` row; no row means `active`.
 */

/** The key-sealing pseudo-org (D155). It owns platform resources and is never a tenant. */
export const PLATFORM_KEY_ORG = 'platform';

/**
 * A suspended or deleting org is read-only: only `risk: read` permissions stay allowed (O10), plus
 * `org:delete`, so an owner can always ask for their data to be removed, suspended or not.
 */
const READ_ONLY_PERMISSIONS: ReadonlySet<Permission> = new Set([...permissionsWithRisk(permissionCatalog, 'read'), 'org:delete']);

/** How long a cached status is trusted. Writes here clear it at once; this only bounds other writers. */
const STATUS_TTL_MS = 5_000;

const BUILT_IN_SLUG_SUFFIX_TRIES = 20;

interface StateRow {
	org_id: string;
	status: OrgStatus;
	name: string | null;
	slug: string | null;
	created_by: string | null;
	created_via: OrgCreatedVia | null;
	suspended_at: number | null;
	suspended_by: string | null;
	suspended_reason: string | null;
	delete_requested_at: number | null;
	delete_requested_by: string | null;
	purge_at: number | null;
	purge_started_at: number | null;
	purged_at: number | null;
	purge_report_json: string | null;
	updated_at: number;
}

/** What a started purge recorded about the org, so it can finish after the org's rows are gone. */
interface PurgeLedger extends OrgPurgeReport {
	/** Ids of org-owned parents whose child rows (keyed by parent id, not org) go at the finish. */
	parents: Record<string, string[]>;
}

export class OrgLifecycleService {
	readonly #status = new Map<string, { status: OrgStatus; at: number }>();

	constructor(private readonly ctx: CoreContext) {}

	// ------------------------------------------------------------------ reads

	/** An org's status; `active` when it has no `org_state` row. */
	status(orgId: string): OrgStatus {
		if (!orgId || orgId === PLATFORM_KEY_ORG) return 'active';
		const now = this.ctx.now();
		const cached = this.#status.get(orgId);
		if (cached && now - cached.at < STATUS_TTL_MS) return cached.status;
		const status = this.row(orgId)?.status ?? 'active';
		this.#status.set(orgId, { status, at: now });
		return status;
	}

	isActive(orgId: string): boolean {
		return this.status(orgId) === 'active';
	}

	/** Every org that is not `active` (suspended, deleting or purged), for desired state (O10). */
	inactiveOrgIds(): Set<string> {
		try {
			return new Set(
				this.ctx.sqlite
					.query<{ org_id: string }, []>("SELECT org_id FROM org_state WHERE status != 'active'")
					.all()
					.map((row) => row.org_id),
			);
		} catch {
			return new Set();
		}
	}

	/** Whether `permission` may still be used in an org that is not active (O10a). */
	allowedWhileInactive(permission: Permission): boolean {
		return READ_ONLY_PERMISSIONS.has(permission);
	}

	view(orgId: string): OrgStateView {
		const row = this.row(orgId);
		return {
			orgId,
			status: row?.status ?? 'active',
			createdVia: row?.created_via ?? null,
			suspendedAt: iso(row?.suspended_at),
			suspendedReason: row?.suspended_reason ?? null,
			deleteRequestedAt: iso(row?.delete_requested_at),
			purgeAt: iso(row?.purge_at),
			purgeStartedAt: iso(row?.purge_started_at),
		};
	}

	/** May this person create an org now (O5)? Platform admins always may, from a session. */
	allowance(principal: Principal): OrgCreationAllowance {
		const owned = this.ownedCount(principal.userId);
		if (principal.credential !== 'session')
			return { allowed: false, reason: 'Organisations are created from the dashboard.', owned, limit: null };
		if (this.isPlatformOrgAdmin(principal)) return { allowed: true, reason: null, owned, limit: null };
		const policies = this.ctx.policies.get();
		const limit = policies.orgMaxOwnedPerUser;
		if (!policies.orgSelfService)
			return { allowed: false, reason: 'Only a platform admin can create organisations on this install.', owned, limit };
		if (owned >= limit)
			return {
				allowed: false,
				reason: `You already own ${owned} organisation${owned === 1 ? '' : 's'}, the most this install allows.`,
				owned,
				limit,
			};
		return { allowed: true, reason: null, owned, limit };
	}

	// ------------------------------------------------------------------ create (O5)

	/**
	 * Create an org. The creator becomes its owner, unless a platform admin names `ownerEmail`:
	 * then the org starts with only a pending owner invitation, which the caller's route emails.
	 */
	create(principal: Principal, raw: unknown): OrgCreated {
		const input = orgCreateSchema.parse(raw);
		const allowance = this.allowance(principal);
		if (!allowance.allowed) throw new ForbiddenError('org:create', allowance.reason ?? undefined);
		const platform = this.isPlatformOrgAdmin(principal);
		if (input.ownerEmail && !platform)
			throw new ForbiddenError('platform:orgs', 'only a platform admin can create an organisation for someone else');
		const name = normaliseOrgName(input.name);
		const slug = input.slug ? this.requireFreeSlug(input.slug) : this.deriveFreeSlug(name);

		const now = this.ctx.now();
		const nowIso = new Date(now).toISOString();
		const orgId = newId('org_');
		const forSomeoneElse = input.ownerEmail && input.ownerEmail !== this.emailOf(principal.userId);
		let invitation: OrgCreated['invitation'] = null;
		this.ctx.sqlite.transaction(() => {
			this.ctx.sqlite.run('INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)', [orgId, name, slug, nowIso]);
			if (forSomeoneElse) {
				const id = newId('inv_');
				// Better Auth accepts this like any invitation it made (status, expiry and email match).
				this.ctx.sqlite.run(
					`INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
					 VALUES (?, ?, ?, 'owner', 'pending', ?, ?, ?)`,
					[id, orgId, input.ownerEmail!, new Date(now + 7 * 86_400_000).toISOString(), nowIso, principal.userId],
				);
				invitation = { id, email: input.ownerEmail! };
			} else {
				this.ctx.sqlite.run(
					'INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)',
					[newId('mem_'), orgId, principal.userId, 'owner', nowIso],
				);
			}
			this.writeState(orgId, {
				status: 'active',
				name,
				slug,
				created_by: principal.userId,
				created_via: platform ? 'platform' : 'self-service',
			});
			this.applyDefaultQuotas(orgId);
		})();
		if (!forSomeoneElse) this.ctx.iam.syncMemberRole(orgId, principal.userId);
		const record = {
			action: 'org.create',
			resource: 'org',
			resourceId: orgId,
			args: { name, slug, via: platform ? 'platform' : 'self-service', ...(invitation ? { ownerEmail: input.ownerEmail } : {}) },
			result: 'ok' as const,
		};
		// One row in the new org (its history starts here) and one in the caller's.
		this.ctx.audit.record({ ...record, principal: { ...principal, orgId } });
		if (principal.orgId && principal.orgId !== orgId) this.ctx.audit.record({ ...record, principal });
		return { id: orgId, name, slug, invitation };
	}

	/** Record how the setup wizard or open signup made an org, so the platform page can show it. */
	recordBootstrap(orgId: string, userId: string, via: Extract<OrgCreatedVia, 'setup' | 'open-signup'>): void {
		if (this.row(orgId)) return;
		const org = this.organization(orgId);
		this.writeState(orgId, { status: 'active', name: org?.name ?? null, slug: org?.slug ?? null, created_by: userId, created_via: via });
	}

	// ------------------------------------------------------------------ leave and transfer (O6, O7)

	/** Leave the principal's org. The last owner can't; their bindings, keys and grants go with them. */
	leave(principal: Principal): { orgId: string; nextOrgId: string | null } {
		requireSession(principal, 'leave an organisation');
		const orgId = principal.orgId;
		const member = membershipIn(this.ctx.sqlite, orgId, principal.userId);
		if (!member) throw new NotFoundError('Membership');
		if (member.role === 'owner' && this.ownerCount(orgId) <= 1)
			throw new ConflictError('You are the only owner. Transfer ownership to another member first, or delete the organisation.');
		const now = this.ctx.now();
		this.ctx.sqlite.transaction(() => {
			this.ctx.sqlite.run('DELETE FROM member WHERE organizationId = ? AND userId = ?', [orgId, principal.userId]);
			this.ctx.sqlite.run(
				"UPDATE access_keys SET revoked_at = ? WHERE org_id = ? AND principal_type = 'user' AND principal_id = ? AND revoked_at IS NULL",
				[now, orgId, principal.userId],
			);
			this.ctx.sqlite.run('DELETE FROM mcp_grant_orgs WHERE org_id = ? AND user_id = ?', [orgId, principal.userId]);
		})();
		this.ctx.iam.removeUserBindings(orgId, principal.userId);
		this.ctx.audit.record({ principal, action: 'org.leave', resource: 'org', resourceId: orgId, args: { role: member.role }, result: 'ok' });
		const nextOrgId = this.moveSessionsOff(orgId, principal.userId);
		return { orgId, nextOrgId };
	}

	/**
	 * Hand ownership to another member (O7): they become owner and the caller becomes admin. Both
	 * built-in bindings are re-synced so the engine agrees with `member.role` at once.
	 */
	transfer(principal: Principal, raw: unknown): { owner: string; previousOwner: string } {
		requireSession(principal, 'transfer ownership');
		this.ctx.iam.require(principal, 'org:transfer', { type: 'org' });
		const { userId } = orgTransferSchema.parse(raw);
		if (userId === principal.userId) throw new ValidationError('You already own this organisation.');
		const self = membershipIn(this.ctx.sqlite, principal.orgId, principal.userId);
		if (self?.role !== 'owner') throw new ForbiddenError('org:transfer', 'only an owner can hand over ownership');
		const target = membershipIn(this.ctx.sqlite, principal.orgId, userId);
		if (!target) throw new NotFoundError('Member');
		if (target.role === 'guest') throw new ValidationError('A project guest cannot own the organisation. Make them a member first.');
		this.ctx.sqlite.transaction(() => {
			this.ctx.sqlite.run("UPDATE member SET role = 'owner' WHERE organizationId = ? AND userId = ?", [principal.orgId, userId]);
			this.ctx.sqlite.run("UPDATE member SET role = 'admin' WHERE organizationId = ? AND userId = ?", [principal.orgId, principal.userId]);
		})();
		this.ctx.iam.syncMemberRole(principal.orgId, userId);
		this.ctx.iam.syncMemberRole(principal.orgId, principal.userId);
		this.ctx.audit.record({
			principal,
			action: 'org.transfer',
			resource: 'org',
			resourceId: principal.orgId,
			args: { to: userId, fromRole: target.role },
			result: 'ok',
		});
		return { owner: userId, previousOwner: principal.userId };
	}

	// ------------------------------------------------------------------ delete, restore, suspend (O8, O10)

	/** Schedule the principal's org for purge after the trash window; it is read-only from now on. */
	requestDelete(principal: Principal, raw: unknown): OrgStateView {
		requireSession(principal, 'delete an organisation');
		const orgId = principal.orgId;
		if (orgId === PLATFORM_KEY_ORG) throw new ForbiddenError('org:delete', 'the platform key org cannot be deleted');
		this.ctx.iam.require(principal, 'org:delete', { type: 'org' });
		const { confirmSlug } = orgDeleteSchema.parse(raw);
		const org = this.organization(orgId);
		if (!org) throw new NotFoundError('Organisation');
		if (confirmSlug !== org.slug) throw new ValidationError(`Type the organisation's slug, "${org.slug}", to confirm.`);
		const current = this.status(orgId);
		if (current === 'deleting') return this.view(orgId);
		const now = this.ctx.now();
		this.writeState(orgId, {
			status: 'deleting',
			name: org.name,
			slug: org.slug,
			delete_requested_at: now,
			delete_requested_by: principal.userId,
			purge_at: now + this.ctx.policies.trashMs(),
		});
		this.ctx.audit.record({
			principal,
			action: 'org.delete',
			resource: 'org',
			resourceId: orgId,
			args: { slug: org.slug, purgeAt: new Date(now + this.ctx.policies.trashMs()).toISOString(), was: current },
			result: 'ok',
		});
		this.ctx.projects.bump(orgId);
		return this.view(orgId);
	}

	/**
	 * Cancel a scheduled deletion. An owner of the org or a platform admin may, until the purge has
	 * started. The org returns to `suspended` if a platform admin had suspended it before.
	 */
	restore(principal: Principal, orgId: string): OrgStateView {
		requireSession(principal, 'restore an organisation');
		const row = this.row(orgId);
		if (!row || row.status !== 'deleting') throw new ConflictError('That organisation is not scheduled for deletion.');
		const owner = membershipIn(this.ctx.sqlite, orgId, principal.userId)?.role === 'owner';
		if (!owner && !this.isPlatformOrgAdmin(principal)) throw new ForbiddenError('org:delete', 'only an owner or a platform admin can cancel a deletion');
		if (row.purge_started_at) throw new ConflictError('The purge has already started; it cannot be cancelled.');
		this.writeState(orgId, {
			status: row.suspended_at ? 'suspended' : 'active',
			delete_requested_at: null,
			delete_requested_by: null,
			purge_at: null,
		});
		this.audit(principal, orgId, 'org.restore', {});
		this.ctx.projects.bump(orgId);
		return this.view(orgId);
	}

	/** Stop a tenant (O10): read-only for its members, no routes, compute or public endpoints. */
	suspend(principal: Principal, orgId: string, raw: unknown): OrgStateView {
		this.requirePlatform(principal);
		const { reason } = orgSuspendSchema.parse(raw);
		if (orgId === PLATFORM_KEY_ORG) throw new ForbiddenError('platform:orgs', 'the platform key org cannot be suspended');
		const org = this.organization(orgId);
		if (!org) throw new NotFoundError('Organisation');
		const row = this.row(orgId);
		const now = this.ctx.now();
		// A deleting org stays deleting; the suspension is recorded so a restore keeps it stopped.
		this.writeState(orgId, {
			status: row?.status === 'deleting' ? 'deleting' : 'suspended',
			name: org.name,
			slug: org.slug,
			suspended_at: now,
			suspended_by: principal.userId,
			suspended_reason: reason,
		});
		this.audit(principal, orgId, 'org.suspend', { reason });
		this.ctx.projects.bump(orgId);
		return this.view(orgId);
	}

	unsuspend(principal: Principal, orgId: string): OrgStateView {
		this.requirePlatform(principal);
		const row = this.row(orgId);
		if (!row?.suspended_at) throw new ConflictError('That organisation is not suspended.');
		this.writeState(orgId, {
			status: row.status === 'deleting' ? 'deleting' : 'active',
			suspended_at: null,
			suspended_by: null,
			suspended_reason: null,
		});
		this.audit(principal, orgId, 'org.unsuspend', {});
		this.ctx.projects.bump(orgId);
		return this.view(orgId);
	}

	// ------------------------------------------------------------------ purge (O9)

	/** Platform admin: purge a deleting org without waiting for the window. */
	/**
	 * Platform admin: purge a deleting org without waiting for the window. Once the purge has
	 * started, `finish` stops waiting for nodes that have not confirmed their data is gone: the
	 * rest of the org is deleted and those resources are listed as abandoned.
	 */
	async purgeNow(principal: Principal, orgId: string, options: { finish?: boolean } = {}): Promise<OrgStateView> {
		this.requirePlatform(principal);
		const row = this.row(orgId);
		if (row?.status !== 'deleting') throw new ConflictError('Only an organisation scheduled for deletion can be purged.');
		if (options.finish && !row.purge_started_at) throw new ConflictError('The purge has not started yet; purge it first.');
		this.writeState(orgId, { purge_at: Math.min(row.purge_at ?? Infinity, this.ctx.now()) });
		this.audit(principal, orgId, options.finish ? 'org.purge_finish' : 'org.purge_now', {});
		await this.advancePurge(orgId, { abandon: options.finish === true });
		return this.view(orgId);
	}

	/** Maintenance sweep: start purges whose window has passed and advance ones already started. */
	async purgeExpired(): Promise<number> {
		let due: StateRow[] = [];
		try {
			due = this.ctx.sqlite
				.query<StateRow, [number]>("SELECT * FROM org_state WHERE status = 'deleting' AND purge_at IS NOT NULL AND purge_at <= ?")
				.all(this.ctx.now());
		} catch {
			return 0;
		}
		let finished = 0;
		for (const row of due) {
			try {
				if (await this.advancePurge(row.org_id)) finished++;
			} catch (error) {
				console.error(`[orgs] purge of ${row.org_id} failed:`, error);
			}
		}
		return finished;
	}

	/**
	 * One step of a purge. The first call tears down projects and asks each service to delete and
	 * purge its resources (node-side data goes through the existing purge queues). Each later call
	 * finishes once nothing node-backed is left. Returns true when the org is gone.
	 */
	private async advancePurge(orgId: string, options: { abandon?: boolean } = {}): Promise<boolean> {
		if (orgId === PLATFORM_KEY_ORG) return false;
		const row = this.row(orgId);
		if (row?.status !== 'deleting') return false;
		const ledger = parseLedger(row.purge_report_json);
		if (!row.purge_started_at) {
			await this.startPurge(orgId, ledger);
			this.writeState(orgId, { purge_started_at: this.ctx.now(), purge_report_json: JSON.stringify(ledger) });
		}
		const startedAt = row.purge_started_at ?? this.ctx.now();
		// A node that is gone, or never runs its purge, must not keep a tenant's org alive for ever.
		const overdue = this.ctx.now() - startedAt >= ORG_PURGE_ABANDON_DAYS * 86_400_000;
		if (this.nodeBackedLeft(orgId).length > 0 && !options.abandon && !overdue) {
			// Retry a resource whose delete failed last time; one that is purging just waits.
			await this.requestResourcePurges(orgId, ledger);
			ledger.waitingFor = this.nodeBackedLeft(orgId);
			this.writeState(orgId, { purge_report_json: JSON.stringify(ledger) });
			if (ledger.waitingFor.length > 0) return false;
		}
		// Whatever is still listed now is given up on: its rows go, its data stays on the node.
		ledger.abandoned = this.nodeBackedLeft(orgId);
		this.finishPurge(orgId, row, ledger);
		return true;
	}

	private async startPurge(orgId: string, ledger: PurgeLedger): Promise<void> {
		// Remember parent ids now: their child tables key by parent, and the parents go first.
		for (const child of ORG_PURGE_CHILD_TABLES) {
			if (ledger.parents[child.parent]) continue;
			ledger.parents[child.parent] = this.ctx.sqlite
				.query<{ id: string }, [string]>(`SELECT id FROM ${child.parent} WHERE org_id = ?`)
				.all(orgId)
				.map((item) => item.id);
		}
		const projects = this.ctx.sqlite
			.query<{ id: string }, [string]>('SELECT id FROM projects WHERE org_id = ?')
			.all(orgId);
		for (const { id } of projects) {
			const project = this.ctx.db.select().from(projectsTable).where(eq(projectsTable.id, id)).get() as ProjectRow | undefined;
			if (!project) continue;
			await step(ledger, `project ${project.slug}`, () => this.ctx.projects.purgeRow(project));
		}
		await this.requestResourcePurges(orgId, ledger);
		await step(ledger, 'cloud shells', () => this.ctx.cloudShells.resetForOrg(orgId));
		const system = buildSystemPrincipal('system:org-purge', orgId);
		for (const pool of this.ctx.sqlite.query<{ id: string; name: string }, [string]>('SELECT id, name FROM user_pools WHERE org_id = ?').all(orgId))
			await step(ledger, `user pool ${pool.name}`, () => this.ctx.userPools.delete(system, pool.id));
		for (const domain of this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM email_domains WHERE org_id = ?').all(orgId))
			await step(ledger, `email domain ${domain.name}`, () => this.ctx.email.deleteDomain(system, domain.name));
		for (const repo of this.ctx.sqlite.query<{ name: string }, [string]>('SELECT name FROM registry_repositories WHERE org_id = ?').all(orgId))
			await step(ledger, `registry ${repo.name}`, () => this.ctx.registry.purgeRepositoryAsSystem(repo.name));
	}

	/** Delete, then purge-now, every node-backed resource that is not already purging. */
	private async requestResourcePurges(orgId: string, ledger: PurgeLedger): Promise<void> {
		const system = buildSystemPrincipal('system:org-purge', orgId);
		const services = [
			{ table: 'databases', kind: 'database', service: this.ctx.databases },
			{ table: 'storage_instances', kind: 'storage', service: this.ctx.storage },
			{ table: 'brokers', kind: 'broker', service: this.ctx.brokers },
			{ table: 'k8s_clusters', kind: 'kubernetes', service: this.ctx.kubernetes },
		] as const;
		for (const { table, kind, service } of services) {
			const rows = this.ctx.sqlite
				.query<{ name: string; deleted_at: number | null; purge_requested_at: number | null }, [string]>(
					`SELECT name, deleted_at, ${hasColumn(this.ctx, table, 'purge_requested_at') ? 'purge_requested_at' : 'NULL AS purge_requested_at'} FROM ${table} WHERE org_id = ?`,
				)
				.all(orgId);
			for (const row of rows) {
				if (row.purge_requested_at) continue;
				await step(ledger, `${kind} ${row.name}`, () => {
					if (!row.deleted_at) service.delete(system, row.name);
					service.purgeNow(system, row.name);
				});
			}
		}
	}

	/** Node-backed resources still present for the org (their node purge has not reported yet). */
	private nodeBackedLeft(orgId: string): OrgPurgeItem[] {
		const out: OrgPurgeItem[] = [];
		for (const [table, kind] of [
			['databases', 'database'],
			['storage_instances', 'storage'],
			['brokers', 'broker'],
			['k8s_clusters', 'kubernetes'],
			['cloud_shells', 'cloud shell'],
		] as const) {
			try {
				// A cloud shell has no name; it is listed by id until its node reports the disk deleted.
				const column = hasColumn(this.ctx, table, 'name') ? 'name' : 'id';
				for (const row of this.ctx.sqlite
					.query<{ name: string; node: string | null; status: string | null }, [string]>(
						`SELECT t.${column} AS name, n.name AS node, n.status AS status
						   FROM ${table} t LEFT JOIN nodes n ON n.id = t.node_id
						  WHERE t.org_id = ?`,
					)
					.all(orgId))
					out.push({ kind, name: row.name, node: row.node, nodeStatus: row.status });
			} catch {
				// Table not present on this install.
			}
		}
		return out;
	}

	/** Delete every remaining org row, then the Better Auth rows, then the org key (crypto-shred). */
	private finishPurge(orgId: string, row: StateRow, ledger: PurgeLedger): void {
		const org = this.organization(orgId);
		this.ctx.sqlite.transaction(() => {
			for (const child of ORG_PURGE_CHILD_TABLES) {
				const ids = ledger.parents[child.parent] ?? [];
				for (let i = 0; i < ids.length; i += 500) {
					const chunk = ids.slice(i, i + 500);
					this.ctx.sqlite.run(`DELETE FROM ${child.table} WHERE ${child.column} IN (${chunk.map(() => '?').join(',')})`, chunk);
				}
			}
			for (const table of ORG_PURGE_TABLES) this.ctx.sqlite.run(`DELETE FROM ${table} WHERE org_id = ?`, [orgId]);
			this.ctx.sqlite.run('DELETE FROM log_settings WHERE scope_id = ?', [orgId]);
			// Better Auth: keys minted in this org, then invitations and members (also FK-cascaded).
			try {
				this.ctx.sqlite.run("DELETE FROM apikey WHERE json_extract(metadata, '$.orgId') = ?", [orgId]);
			} catch {
				// No `apikey` table (unit tests) or metadata that is not JSON.
			}
			this.ctx.sqlite.run('UPDATE session SET activeOrganizationId = NULL WHERE activeOrganizationId = ?', [orgId]);
			this.ctx.sqlite.run('UPDATE user SET lastOrganizationId = NULL WHERE lastOrganizationId = ?', [orgId]);
			this.ctx.sqlite.run('DELETE FROM invitation WHERE organizationId = ?', [orgId]);
			this.ctx.sqlite.run('DELETE FROM member WHERE organizationId = ?', [orgId]);
			this.ctx.sqlite.run('DELETE FROM organization WHERE id = ?', [orgId]);
			// Last: anything sealed that a step missed can no longer be opened.
			this.ctx.sqlite.run('DELETE FROM org_keys WHERE org_id = ?', [orgId]);
			this.writeState(orgId, {
				status: 'purged',
				name: org?.name ?? row.name,
				slug: org?.slug ?? row.slug,
				purged_at: this.ctx.now(),
				purge_report_json: JSON.stringify({ waitingFor: [], errors: ledger.errors, abandoned: ledger.abandoned, parents: {} } satisfies PurgeLedger),
			});
		})();
		this.ctx.audit.record({
			principal: buildSystemPrincipal('system:org-purge', PLATFORM_KEY_ORG),
			action: 'org.purge',
			resource: 'org',
			resourceId: orgId,
			args: { slug: org?.slug ?? row.slug, errors: ledger.errors.length, abandoned: ledger.abandoned },
			result: 'ok',
		});
		this.ctx.projects.bump();
	}

	// ------------------------------------------------------------------ platform page (O11)

	/**
	 * Every org on the install. Writes on the platform page need a platform admin's session; this
	 * read also serves MCP's `list_organizations` (D129: fleet reads work from any surface of a
	 * platform admin), but never to a platform viewer or operator: tenants are an admin's business.
	 */
	platformList(principal: Principal): PlatformOrgView[] {
		const sessionAdmin = principal.credential === 'session' && this.isPlatformOrgAdmin(principal);
		const readingAdmin = principal.platformAdmin === true && this.ctx.platformIam.allows(principal, 'platform:read');
		if (!sessionAdmin && !readingAdmin) throw new ForbiddenError('platform:orgs');
		const orgs = this.ctx.sqlite
			.query<{ id: string; name: string; slug: string; createdAt: string | null }, []>(
				'SELECT id, name, slug, createdAt FROM organization ORDER BY createdAt ASC',
			)
			.all();
		const views = orgs.map((org) => this.platformView(org));
		// Purged orgs stay listed as tombstones so their reserved slugs are explained.
		for (const row of this.ctx.sqlite.query<StateRow, []>("SELECT * FROM org_state WHERE status = 'purged' ORDER BY purged_at DESC").all())
			views.push(this.tombstoneView(row));
		return views;
	}

	platformDetail(principal: Principal, orgId: string): PlatformOrgDetail {
		this.requirePlatform(principal);
		const org = this.organization(orgId);
		if (!org) {
			const row = this.row(orgId);
			if (row?.status === 'purged') return { ...this.tombstoneView(row), memberList: [] };
			throw new NotFoundError('Organisation');
		}
		const memberList = this.ctx.sqlite
			.query<{ userId: string; email: string | null; name: string | null; role: string; createdAt: string | null }, [string]>(
				`SELECT m.userId, u.email, u.name, m.role, m.createdAt
				   FROM member m LEFT JOIN user u ON u.id = m.userId
				  WHERE m.organizationId = ? ORDER BY m.createdAt ASC`,
			)
			.all(orgId)
			.map((m) => ({ userId: m.userId, email: m.email, name: m.name, role: m.role, joinedAt: m.createdAt }));
		return { ...this.platformView(org), memberList };
	}

	/** Set an org's quotas from the platform page, without being a member of it. */
	setQuotas(principal: Principal, orgId: string, update: Record<string, unknown>): void {
		this.requirePlatform(principal);
		if (!this.ctx.platformIam.allows(principal, 'platform:quotas')) throw new ForbiddenError('platform:quotas');
		if (!this.organization(orgId)) throw new NotFoundError('Organisation');
		this.ctx.quota.set(orgId, update);
		this.audit(principal, orgId, 'quota.set', update);
	}

	// ------------------------------------------------------------------ internals

	private platformView(org: { id: string; name: string; slug: string; createdAt: string | null }): PlatformOrgView {
		const row = this.row(org.id);
		const count = (sql: string) => {
			try {
				return this.ctx.sqlite.query<{ n: number }, [string]>(sql).get(org.id)?.n ?? 0;
			} catch {
				return 0;
			}
		};
		const owners = this.ctx.sqlite
			.query<{ userId: string; email: string | null; name: string | null }, [string]>(
				"SELECT m.userId, u.email, u.name FROM member m LEFT JOIN user u ON u.id = m.userId WHERE m.organizationId = ? AND m.role = 'owner'",
			)
			.all(org.id);
		const pendingOwner = this.ctx.sqlite
			.query<{ email: string }, [string, string]>(
				"SELECT email FROM invitation WHERE organizationId = ? AND role = 'owner' AND status = 'pending' AND expiresAt > ? LIMIT 1",
			)
			.get(org.id, new Date(this.ctx.now()).toISOString());
		return {
			id: org.id,
			name: org.name,
			slug: org.slug,
			status: row?.status ?? 'active',
			createdAt: org.createdAt,
			createdVia: row?.created_via ?? null,
			owners,
			pendingOwnerEmail: pendingOwner?.email ?? null,
			members: count('SELECT COUNT(*) AS n FROM member WHERE organizationId = ?'),
			projects: count('SELECT COUNT(*) AS n FROM projects WHERE org_id = ? AND deleted_at IS NULL'),
			databases: count('SELECT COUNT(*) AS n FROM databases WHERE org_id = ? AND deleted_at IS NULL'),
			storageInstances: count('SELECT COUNT(*) AS n FROM storage_instances WHERE org_id = ? AND deleted_at IS NULL'),
			suspendedReason: row?.suspended_reason ?? null,
			purgeAt: iso(row?.purge_at),
			purgeReport: row?.purge_started_at ? reportOf(row.purge_report_json) : null,
		};
	}

	private tombstoneView(row: StateRow): PlatformOrgView {
		return {
			id: row.org_id,
			name: row.name ?? row.org_id,
			slug: row.slug ?? '',
			status: 'purged',
			createdAt: null,
			createdVia: row.created_via,
			owners: [],
			pendingOwnerEmail: null,
			members: 0,
			projects: 0,
			databases: 0,
			storageInstances: 0,
			suspendedReason: null,
			purgeAt: iso(row.purged_at),
			purgeReport: reportOf(row.purge_report_json),
		};
	}

	private requirePlatform(principal: Principal): void {
		if (principal.credential !== 'session') throw new ForbiddenError('platform:orgs', 'a platform admin’s dashboard session is required');
		if (!this.isPlatformOrgAdmin(principal)) throw new ForbiddenError('platform:orgs');
	}

	private isPlatformOrgAdmin(principal: Principal): boolean {
		return this.ctx.platformIam.allows(principal, 'platform:orgs');
	}

	private audit(principal: Principal, orgId: string, action: string, args: Record<string, unknown>): void {
		const record = { action, resource: 'org', resourceId: orgId, args, result: 'ok' as const };
		// The tenant sees what was done to it; the operator's own org keeps the trail too.
		this.ctx.audit.record({ ...record, principal: { ...principal, orgId } });
		if (principal.orgId !== orgId) this.ctx.audit.record({ ...record, principal });
	}

	private row(orgId: string): StateRow | undefined {
		try {
			return this.ctx.sqlite.query<StateRow, [string]>('SELECT * FROM org_state WHERE org_id = ?').get(orgId) ?? undefined;
		} catch {
			return undefined;
		}
	}

	private writeState(orgId: string, patch: Partial<Omit<StateRow, 'org_id' | 'updated_at'>>): void {
		const now = this.ctx.now();
		const existing = this.row(orgId);
		const next = { ...(existing ?? emptyState(orgId)), ...patch, updated_at: now };
		this.ctx.sqlite.run(
			`INSERT INTO org_state (org_id, status, name, slug, created_by, created_via, suspended_at, suspended_by, suspended_reason,
			   delete_requested_at, delete_requested_by, purge_at, purge_started_at, purged_at, purge_report_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(org_id) DO UPDATE SET status = excluded.status, name = excluded.name, slug = excluded.slug,
			   created_by = excluded.created_by, created_via = excluded.created_via, suspended_at = excluded.suspended_at,
			   suspended_by = excluded.suspended_by, suspended_reason = excluded.suspended_reason,
			   delete_requested_at = excluded.delete_requested_at, delete_requested_by = excluded.delete_requested_by,
			   purge_at = excluded.purge_at, purge_started_at = excluded.purge_started_at, purged_at = excluded.purged_at,
			   purge_report_json = excluded.purge_report_json, updated_at = excluded.updated_at`,
			[
				orgId,
				next.status,
				next.name,
				next.slug,
				next.created_by,
				next.created_via,
				next.suspended_at,
				next.suspended_by,
				next.suspended_reason,
				next.delete_requested_at,
				next.delete_requested_by,
				next.purge_at,
				next.purge_started_at,
				next.purged_at,
				next.purge_report_json,
				now,
			],
		);
		this.#status.set(orgId, { status: next.status, at: now });
	}

	private organization(orgId: string): { id: string; name: string; slug: string; createdAt: string | null } | undefined {
		try {
			return (
				this.ctx.sqlite
					.query<{ id: string; name: string; slug: string; createdAt: string | null }, [string]>(
						'SELECT id, name, slug, createdAt FROM organization WHERE id = ?',
					)
					.get(orgId) ?? undefined
			);
		} catch {
			return undefined;
		}
	}

	private ownedCount(userId: string): number {
		try {
			return (
				this.ctx.sqlite
					.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM member WHERE userId = ? AND role = 'owner'")
					.get(userId)?.n ?? 0
			);
		} catch {
			return 0;
		}
	}

	private ownerCount(orgId: string): number {
		return (
			this.ctx.sqlite.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM member WHERE organizationId = ? AND role = 'owner'").get(orgId)?.n ?? 0
		);
	}

	private emailOf(userId: string): string | null {
		try {
			return this.ctx.sqlite.query<{ email: string }, [string]>('SELECT email FROM user WHERE id = ?').get(userId)?.email?.toLowerCase() ?? null;
		} catch {
			return null;
		}
	}

	/** A slug is taken by a live org or by a purged org's tombstone (O14). */
	private slugTaken(slug: string): boolean {
		const live = this.ctx.sqlite.query('SELECT 1 FROM organization WHERE slug = ? LIMIT 1').get(slug);
		if (live) return true;
		try {
			return Boolean(this.ctx.sqlite.query("SELECT 1 FROM org_state WHERE slug = ? AND status = 'purged' LIMIT 1").get(slug));
		} catch {
			return false;
		}
	}

	private requireFreeSlug(raw: string): string {
		const slug = raw.trim().toLowerCase();
		const problem = orgSlugProblem(slug);
		if (problem) throw new ValidationError(problem);
		if (this.slugTaken(slug)) throw new ConflictError(`The slug "${slug}" is already used by another organisation.`);
		return slug;
	}

	private deriveFreeSlug(name: string): string {
		let base = name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40)
			.replace(/-+$/, '');
		if (base.length < 2 || orgSlugProblem(base)) base = `org-${base}`.replace(/-+$/, '').slice(0, 40);
		if (!orgSlugProblem(base) && !this.slugTaken(base)) return base;
		for (let i = 2; i < BUILT_IN_SLUG_SUFFIX_TRIES + 2; i++) {
			const candidate = `${base}-${i}`;
			if (!orgSlugProblem(candidate) && !this.slugTaken(candidate)) return candidate;
		}
		return `${base}-${newId('').slice(-6).toLowerCase()}`;
	}

	/** A new org starts on the platform's default quota template, when one is set (O5). */
	private applyDefaultQuotas(orgId: string): void {
		const template = this.ctx.quota.defaultTemplate?.();
		if (template && Object.keys(template).length > 0) this.ctx.quota.set(orgId, template);
	}

	/**
	 * Point the user's sessions that sit in `orgId` at their next membership, and clear the
	 * remembered org. Returns the org they move to, or null when they have none left.
	 */
	private moveSessionsOff(orgId: string, userId: string): string | null {
		const next =
			this.ctx.sqlite
				.query<{ organizationId: string }, [string, string]>(
					'SELECT organizationId FROM member WHERE userId = ? AND organizationId != ? ORDER BY createdAt ASC LIMIT 1',
				)
				.get(userId, orgId)?.organizationId ?? null;
		this.ctx.sqlite.run('UPDATE session SET activeOrganizationId = ? WHERE userId = ? AND activeOrganizationId = ?', [next, userId, orgId]);
		this.ctx.sqlite.run('UPDATE user SET lastOrganizationId = ? WHERE id = ? AND lastOrganizationId = ?', [next, userId, orgId]);
		return next;
	}
}

function requireSession(principal: Principal, what: string): void {
	if (principal.credential !== 'session') throw new CoreError('session_required', `Sign in to the dashboard to ${what}.`, 403);
}

function emptyState(orgId: string): StateRow {
	return {
		org_id: orgId,
		status: 'active',
		name: null,
		slug: null,
		created_by: null,
		created_via: null,
		suspended_at: null,
		suspended_by: null,
		suspended_reason: null,
		delete_requested_at: null,
		delete_requested_by: null,
		purge_at: null,
		purge_started_at: null,
		purged_at: null,
		purge_report_json: null,
		updated_at: 0,
	};
}

function iso(value: number | null | undefined): string | null {
	return value ? new Date(value).toISOString() : null;
}

function parseLedger(json: string | null): PurgeLedger {
	try {
		const parsed = json ? (JSON.parse(json) as Partial<PurgeLedger>) : {};
		return {
			waitingFor: parsed.waitingFor ?? [],
			errors: parsed.errors ?? [],
			abandoned: parsed.abandoned ?? [],
			parents: parsed.parents ?? {},
		};
	} catch {
		return { waitingFor: [], errors: [], abandoned: [], parents: {} };
	}
}

function reportOf(json: string | null): OrgPurgeReport {
	const ledger = parseLedger(json);
	return { waitingFor: ledger.waitingFor, errors: ledger.errors, abandoned: ledger.abandoned };
}

/** Run one purge step, recording a failure instead of stopping the purge. */
async function step(ledger: PurgeLedger, name: string, run: () => unknown): Promise<void> {
	try {
		await run();
		ledger.errors = ledger.errors.filter((error) => error.step !== name);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		ledger.errors = [...ledger.errors.filter((item) => item.step !== name), { step: name, message }];
	}
}

const columnCache = new WeakMap<object, Map<string, Set<string>>>();
function hasColumn(ctx: CoreContext, table: string, column: string): boolean {
	let tables = columnCache.get(ctx.sqlite);
	if (!tables) {
		tables = new Map();
		columnCache.set(ctx.sqlite, tables);
	}
	let columns = tables.get(table);
	if (!columns) {
		columns = new Set(ctx.sqlite.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name));
		tables.set(table, columns);
	}
	return columns.has(column);
}
