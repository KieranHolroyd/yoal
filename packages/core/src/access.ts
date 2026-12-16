import { and, desc, eq, sql } from 'drizzle-orm';
import { deployments, domains, environments, projects, shareLinks, shareRedemptions } from '@yoal/db';
import {
	contentUrl,
	type AccessMode,
	type Principal,
	type ShareLinkCreate,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { CoreError, NotFoundError, ValidationError } from './errors.ts';
import { siteKeyFor } from './config.ts';
import {
	hashVisitor,
	parseJson,
	randomToken,
	sha256Hex,
	signAccessToken,
	verifyAccessToken,
	verifyPassword,
	type AccessTokenClaims,
} from './util.ts';
import type { ProjectRow } from './projects.ts';

/** Lifetime of the one-time `/_yoal/callback?token=` token (DESIGN §6.4). */
export const CALLBACK_TOKEN_TTL_SECONDS = 60;

export interface ShareLinkView {
	id: string;
	projectId: string;
	deploymentId: string | null;
	/** Clear-text URL, returned only once on creation; null in listings. */
	url: string | null;
	host: string;
	expiresAt: string | null;
	maxVisitors: number | null;
	maxRedemptions: number | null;
	redemptions: number;
	sessionTtlSeconds: number;
	allowedEmails: string[];
	note: string | null;
	revokedAt: string | null;
	createdAt: string;
}

/**
 * A live visitor session started from one of the project's share links. Password and platform
 * sign-ins are stateless cookies and are not listed; "sign out everyone" ends those too.
 */
export interface SiteSessionView {
	id: string;
	kind: 'share';
	shareLinkId: string;
	/** The link's internal note, to tell links apart. */
	note: string | null;
	host: string;
	/** Signed-in address of the visitor, for links restricted to `allowedEmails`. */
	email: string | null;
	startedAt: string;
	expiresAt: string;
}

/** Trimmed, lowercased address: the form share-link allow lists are stored and compared in. */
function normaliseEmail(email: string): string {
	return email.trim().toLowerCase();
}

/** Which access scope a content host belongs to, and so which password guards it. */
export type AccessScope =
	| { kind: 'production' }
	| { kind: 'previews' }
	| { kind: 'environment'; environmentId: string };

/**
 * The protection mode a scope actually uses. A scope with a Yoal Access policy is `access`; the
 * legacy `production_access`/`preview_access`/`environments.access` columns keep a value an older
 * control plane can still act on (`platform`, so nothing becomes public).
 */
export function effectiveAccessMode(mode: string, policyId: string | null | undefined): AccessMode {
	return policyId ? 'access' : (mode as AccessMode);
}

export interface SiteVisit {
	host: string;
	project: ProjectRow;
	deploymentId: string;
	token: string;
	expiresAt: string;
}

/**
 * Protected sites and share links (DESIGN §6.4, D20, D21).
 *
 * The control plane authenticates the human and mints a short-lived, host-bound token; the agent
 * verifies that token and every later request statelessly with the per-project HMAC key. Platform
 * session cookies never reach the content domain.
 */
export interface ContentRoute {
	project: ProjectRow;
	deploymentId: string;
	production: boolean;
	/** Access mode the agent applies to this exact host. */
	access: AccessMode;
	/** The Yoal Access policy that decided it, when `access` is `access`. */
	policyId: string | null;
	/** The scope whose access mode (and password) applies to this host. */
	scope: AccessScope;
}

/** New share links expire after this unless the caller sets an expiry or asks for none (D488). */
export const SHARE_LINK_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class AccessService {
	constructor(private readonly ctx: CoreContext) {}

	view(row: typeof shareLinks.$inferSelect): ShareLinkView {
		const deployment = row.deploymentId
			? this.ctx.db.select().from(deployments).where(eq(deployments.id, row.deploymentId)).get()
			: undefined;
		const project = this.ctx.db.select().from(projects).where(eq(projects.id, row.projectId)).get();
		const host = deployment?.previewHost ?? `${project?.slug ?? 'unknown'}.${this.ctx.config.contentDomain}`;
		return {
			id: row.id,
			projectId: row.projectId,
			deploymentId: row.deploymentId,
			url: null,
			host,
			expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
			maxVisitors: row.maxVisitors,
			maxRedemptions: row.maxRedemptions,
			redemptions: row.redemptions,
			sessionTtlSeconds: row.sessionTtlSeconds,
			allowedEmails: parseJson<string[]>(row.allowedEmailsJson, []),
			note: row.note,
			revokedAt: row.revokedAt ? new Date(row.revokedAt).toISOString() : null,
			createdAt: new Date(row.createdAt).toISOString(),
		};
	}

	async createShareLink(principal: Principal, project: ProjectRow, input: Omit<ShareLinkCreate, 'project'>): Promise<ShareLinkView> {
		this.ctx.iam.require(principal, 'shareLink:create', { type: 'project', id: project.id });
		if (input.deploymentId) {
			const deployment = this.ctx.db
				.select()
				.from(deployments)
				.where(and(eq(deployments.id, input.deploymentId), eq(deployments.projectId, project.id)))
				.get();
			if (!deployment) throw new NotFoundError('Deployment');
		}
		const token = randomToken(32);
		const id = `shr_${crypto.randomUUID().replace(/-/g, '')}`;
		const now = this.ctx.now();
		// D488: a link without an explicit expiry lasts 7 days; "Never" has to be asked for.
		const expiresAt = input.expiresAt
			? Date.parse(input.expiresAt)
			: input.neverExpires
				? null
				: now + SHARE_LINK_DEFAULT_TTL_MS;
		if (expiresAt !== null && (!Number.isFinite(expiresAt) || expiresAt <= now))
			throw new ValidationError('expiresAt must be in the future.');
		this.ctx.db
			.insert(shareLinks)
			.values({
				id,
				orgId: project.orgId,
				projectId: project.id,
				deploymentId: input.deploymentId ?? null,
				tokenHash: sha256Hex(token),
				expiresAt,
				maxVisitors: input.maxVisitors ?? null,
				maxRedemptions: input.maxRedemptions ?? null,
				sessionTtlSeconds: input.sessionTtlSeconds ?? 3600,
				allowedEmailsJson: JSON.stringify((input.allowedEmails ?? []).map(normaliseEmail)),
				note: input.note ?? null,
				createdBy: principal.userId,
				createdAt: now,
			})
			.run();
		const row = this.ctx.db.select().from(shareLinks).where(eq(shareLinks.id, id)).get()!;
		this.ctx.audit.record({
			principal,
			action: 'share_link.create',
			resource: 'shareLink',
			resourceId: id,
			args: { project: project.slug, ...input, token: '[redacted]' },
			result: 'ok',
		});
		// The clear-text token is returned once; the view embeds a non-reversible suffix.
		const view = this.view(row);
		view.url = `${contentUrl(this.ctx.config.platformOrigin, view.host)}/?_yoal_share=${token}`;
		return view;
	}

	listShareLinks(principal: Principal, project: ProjectRow): ShareLinkView[] {
		this.ctx.iam.require(principal, 'shareLink:read', { type: 'project', id: project.id });
		return this.ctx.db
			.select()
			.from(shareLinks)
			.where(and(eq(shareLinks.orgId, principal.orgId), eq(shareLinks.projectId, project.id)))
			.orderBy(desc(shareLinks.createdAt))
			.all()
			.map((row) => this.view(row));
	}

	async revokeShareLink(principal: Principal, project: ProjectRow, id: string): Promise<void> {
		this.ctx.iam.require(principal, 'shareLink:revoke', { type: 'project', id: project.id });
		const row = this.ctx.db
			.select()
			.from(shareLinks)
			.where(and(eq(shareLinks.id, id), eq(shareLinks.projectId, project.id)))
			.get();
		if (!row) throw new NotFoundError('Share link');
		// Idempotent: a second revoke must keep the original revoked_at, or the revocation list would
		// extend for the link and every redemption, and the audit trail would record a second revoke.
		if (row.revokedAt) return;
		const now = this.ctx.now();
		this.ctx.db.update(shareLinks).set({ revokedAt: now }).where(eq(shareLinks.id, id)).run();
		this.ctx.db.update(shareRedemptions).set({ revokedAt: now }).where(eq(shareRedemptions.shareLinkId, id)).run();
		this.ctx.projects.bump(project.orgId);
		this.ctx.audit.record({
			principal,
			action: 'share_link.revoke',
			resource: 'shareLink',
			resourceId: id,
			args: { project: project.slug },
			result: 'ok',
		});
	}

	/**
	 * Live share-link sessions for a project, newest first (at most 500). Sessions that expired, were
	 * revoked, belong to a revoked link or predate the last "sign out everyone" are left out.
	 */
	listSessions(principal: Principal, project: ProjectRow): SiteSessionView[] {
		this.ctx.iam.require(principal, 'shareLink:read', { type: 'project', id: project.id });
		if (project.orgId !== principal.orgId) throw new NotFoundError('Project');
		const epoch = this.epochOf(project.id);
		const productionHost = `${project.slug}.${this.ctx.config.contentDomain}`;
		return this.ctx.sqlite
			.query<
				{
					id: string;
					shareLinkId: string;
					note: string | null;
					previewHost: string | null;
					email: string | null;
					redeemedAt: number;
					expiresAt: number;
				},
				[string, string, number, number]
			>(
				`SELECT r.id AS id, r.share_link_id AS shareLinkId, l.note AS note, d.preview_host AS previewHost,
				        r.email AS email, r.redeemed_at AS redeemedAt, r.expires_at AS expiresAt
				 FROM share_redemptions r
				 JOIN share_links l ON l.id = r.share_link_id
				 LEFT JOIN deployments d ON d.id = l.deployment_id
				 WHERE l.project_id = ? AND l.org_id = ? AND l.revoked_at IS NULL
				   AND r.revoked_at IS NULL AND r.expires_at > ? AND r.site_epoch = ?
				 ORDER BY r.redeemed_at DESC, r.id DESC
				 LIMIT 500`,
			)
			.all(project.id, project.orgId, this.ctx.now(), epoch)
			.map((row) => ({
				id: row.id,
				kind: 'share' as const,
				shareLinkId: row.shareLinkId,
				note: row.note,
				host: row.previewHost ?? productionHost,
				email: row.email,
				startedAt: new Date(row.redeemedAt).toISOString(),
				expiresAt: new Date(row.expiresAt).toISOString(),
			}));
	}

	/** End one share-link session. The agents refuse its cookie once they pull the revocation. */
	async revokeSession(principal: Principal, project: ProjectRow, sessionId: string): Promise<void> {
		this.ctx.iam.require(principal, 'shareLink:revoke', { type: 'project', id: project.id });
		if (project.orgId !== principal.orgId) throw new NotFoundError('Session');
		// Only sessions redeemed from this project's share links can be revoked through it.
		const result = this.ctx.sqlite.run(
			`UPDATE share_redemptions SET revoked_at = ?
			 WHERE id = ? AND revoked_at IS NULL
			   AND share_link_id IN (SELECT id FROM share_links WHERE project_id = ? AND org_id = ?)`,
			[this.ctx.now(), sessionId, project.id, project.orgId],
		);
		if (result.changes === 0) throw new NotFoundError('Session');
		this.ctx.projects.bump(project.orgId);
		this.ctx.audit.record({
			principal,
			action: 'site_session.revoke',
			resource: 'project',
			resourceId: project.id,
			args: { project: project.slug, sessionId },
			result: 'ok',
		});
	}

	/**
	 * Sign out every visitor of a project: password, platform and share-link sessions on every scope.
	 * Bumps the project's session epoch, which rotates its site key, so the agents stop accepting any
	 * cookie or callback token signed before now as soon as they pull the new state. Share links
	 * themselves keep working; revoke a link to stop it starting new sessions.
	 */
	async signOutEveryone(principal: Principal, project: ProjectRow): Promise<{ epoch: number; signedOutAt: string; shareSessions: number }> {
		this.ctx.iam.require(principal, 'project:update', { type: 'project', id: project.id });
		if (project.orgId !== principal.orgId) throw new NotFoundError('Project');
		const shareSessions = this.listSessions(principal, project).length;
		let epoch = 0;
		await this.ctx.audit.wrap(
			{ principal, action: 'site_session.sign_out_all', resource: 'project', resourceId: project.id, args: { project: project.slug } },
			() => {
				this.ctx.sqlite.run('UPDATE projects SET site_session_epoch = site_session_epoch + 1, updated_at = ? WHERE id = ?', [
					this.ctx.now(),
					project.id,
				]);
				epoch = this.epochOf(project.id);
				this.ctx.projects.bump(project.orgId);
			},
		);
		return { epoch, signedOutAt: new Date(this.ctx.now()).toISOString(), shareSessions };
	}

	/** The project's current site key; changes when everyone is signed out or a policy is revoked. */
	siteKeyFor(
		project: Pick<ProjectRow, 'id'>,
		policyId?: string | null,
		resolved?: { epoch?: number; policyVersion?: number },
	): string {
		const version = policyId ? (resolved?.policyVersion ?? this.ctx.accessPolicies.versionOf(policyId)) : 0;
		return siteKeyFor(
			this.ctx.config.siteCookieSecret,
			project.id,
			resolved?.epoch ?? this.epochOf(project.id),
			policyId && version > 0 ? { id: policyId, version } : null,
		);
	}

	private epochOf(projectId: string): number {
		return (
			this.ctx.db
				.select({ epoch: projects.siteSessionEpoch })
				.from(projects)
				.where(eq(projects.id, projectId))
				.get()?.epoch ?? 0
		);
	}

	/** Resolve a content hostname to the project + deployment it serves. */
	resolveHost(host: string): ContentRoute | null {
		return this.resolveContentHost(host);
	}

	/**
	 * Resolve a content hostname to the project, the deployment it serves and the access mode the
	 * agent applies. Covers verified custom domains, immutable preview hosts, environment hosts
	 * (`<slug>--<env>.<contentDomain>`, D14) and bare project hosts (`<slug>.<contentDomain>`).
	 */
	resolveContentHost(host: string): ContentRoute | null {
		const cleanHost = host.split(':')[0]!.toLowerCase();
		// A verified custom domain serves the project's production pointer (the agent clones that
		// route onto the custom host), so access checks use the same deployment as production.
		const custom = this.ctx.db
			.select()
			.from(domains)
			.where(and(eq(domains.hostname, cleanHost), sql`${domains.status} IN ('verified','active')`))
			.get();
		if (custom) {
			const owner = this.ctx.db.select().from(projects).where(eq(projects.id, custom.projectId)).get() as
				| ProjectRow
				| undefined;
			if (owner && !owner.deletedAt && owner.productionDeploymentId)
				return {
					project: owner,
					deploymentId: owner.productionDeploymentId,
					production: true,
					access: effectiveAccessMode(owner.productionAccess, owner.productionAccessPolicyId),
					policyId: owner.productionAccessPolicyId ?? null,
					scope: { kind: 'production' },
				};
			return null;
		}
		const deployment = this.ctx.db
			.select()
			.from(deployments)
			.where(and(eq(deployments.previewHost, cleanHost), eq(deployments.status, 'active')))
			.get();
		if (deployment) {
			const project = this.ctx.db.select().from(projects).where(eq(projects.id, deployment.projectId)).get() as ProjectRow | undefined;
			if (project && !project.deletedAt)
				return {
					project,
					deploymentId: deployment.id,
					production: false,
					access: effectiveAccessMode(project.previewAccess, project.previewAccessPolicyId),
					policyId: project.previewAccessPolicyId ?? null,
					scope: { kind: 'previews' },
				};
		}
		const suffix = `.${this.ctx.config.contentDomain}`;
		if (!cleanHost.endsWith(suffix)) return null;
		const label = cleanHost.slice(0, -suffix.length);
		const projectBySlug = (slug: string) =>
			this.ctx.db
				.select()
				.from(projects)
				.where(and(eq(projects.slug, slug), sql`${projects.deletedAt} IS NULL`))
				.get() as ProjectRow | undefined;

		// Bare `<slug>.<contentDomain>` always wins so a project whose slug contains `--` keeps
		// serving; environment hosts are only considered when no project owns the label.
		const bare = projectBySlug(label);
		if (bare?.productionDeploymentId)
			return {
				project: bare,
				deploymentId: bare.productionDeploymentId,
				production: true,
				access: effectiveAccessMode(bare.productionAccess, bare.productionAccessPolicyId),
				policyId: bare.productionAccessPolicyId ?? null,
				scope: { kind: 'production' },
			};

		const separator = label.lastIndexOf('--');
		if (separator > 0) {
			const project = projectBySlug(label.slice(0, separator));
			const environmentSlug = label.slice(separator + 2);
			if (project && environmentSlug) {
				const environment = this.ctx.db
					.select()
					.from(environments)
					.where(and(eq(environments.projectId, project.id), eq(environments.slug, environmentSlug)))
					.get();
				if (environment?.deploymentId)
					return {
						project,
						deploymentId: environment.deploymentId,
						production: true,
						access: effectiveAccessMode(
							environment.isProduction ? project.productionAccess : environment.access,
							environment.isProduction
								? project.productionAccessPolicyId
								: environment.accessPolicyId,
						),
						policyId: (environment.isProduction
							? project.productionAccessPolicyId
							: environment.accessPolicyId) ?? null,
						scope: environment.isProduction
							? { kind: 'production' }
							: { kind: 'environment', environmentId: environment.id },
					};
			}
		}
		return null;
	}

	/** The return-URL allowlist for protected-site login: content hosts, localhost, verified customs. */
	isAllowedReturnHost(host: string): boolean {
		const cleanHost = host.split(':')[0]!.toLowerCase();
		if (
			cleanHost === this.ctx.config.contentDomain ||
			cleanHost.endsWith(`.${this.ctx.config.contentDomain}`) ||
			cleanHost === 'localhost' ||
			cleanHost.endsWith('.localhost')
		)
			return true;
		return Boolean(
			this.ctx.db
				.select({ id: domains.id })
				.from(domains)
				.where(and(eq(domains.hostname, cleanHost), sql`${domains.status} IN ('verified','active')`))
				.get(),
		);
	}

	/** A logged-in platform user visiting a `platform`-mode site. */
	platformAccess(principal: Principal, host: string): SiteVisit {
		const resolved = this.resolveHost(host);
		if (!resolved) throw new NotFoundError('Site');
		if (resolved.project.orgId !== principal.orgId) throw new NotFoundError('Site');
		return this.mint(resolved.project, host, principal.userId, 'platform', 60 * 60, undefined, resolved.deploymentId);
	}

	/**
	 * A visitor who passed the host's Yoal Access policy (IAM.md I25). The caller evaluates the
	 * policy first; this only mints the host-bound, one-time callback token the agent exchanges for
	 * its host-only cookie. `email` is carried so the app receives `Yoal-Access-Email`.
	 */
	accessVisit(principal: Principal, host: string, email: string | null): SiteVisit {
		const resolved = this.resolveHost(host);
		if (!resolved || resolved.access !== 'access' || !resolved.policyId) throw new NotFoundError('Site');
		if (resolved.project.orgId !== principal.orgId) throw new NotFoundError('Site');
		return this.mint(
			resolved.project,
			host,
			principal.userId,
			'access',
			8 * 60 * 60,
			undefined,
			resolved.deploymentId,
			email?.toLowerCase(),
			resolved.policyId,
		);
	}

	/**
	 * Password mode: verified on the control plane against the password of the scope that serves
	 * this host (production, previews or a named environment), then bound to the host. A host whose
	 * scope is not in password mode never accepts a password, whatever another scope uses.
	 */
	passwordAccess(host: string, password: string): SiteVisit {
		const resolved = this.resolveHost(host);
		if (!resolved) throw new NotFoundError('Site');
		if (resolved.access !== 'password' || !verifyPassword(password, this.passwordHashFor(resolved)))
			throw new CoreError('invalid_password', 'Incorrect password', 403);
		return this.mint(
			resolved.project,
			host,
			`password:${resolved.project.id}`,
			'password',
			12 * 60 * 60,
			undefined,
			resolved.deploymentId,
		);
	}

	private passwordHashFor(route: ContentRoute): string | null {
		const scope = route.scope;
		if (scope.kind === 'environment')
			return (
				this.ctx.db
					.select({ hash: environments.passwordHash })
					.from(environments)
					.where(and(eq(environments.id, scope.environmentId), eq(environments.projectId, route.project.id)))
					.get()?.hash ?? null
			);
		const row = this.ctx.db
			.select({ production: projects.productionPasswordHash, previews: projects.previewPasswordHash })
			.from(projects)
			.where(eq(projects.id, route.project.id))
			.get();
		return (scope.kind === 'production' ? row?.production : row?.previews) ?? null;
	}

	/**
	 * Redeem a share link. A visit is a redemption, not a page load (D21); the counter update is
	 * conditional so concurrent requests cannot exceed the cap.
	 */
	shareAccess(rawToken: string, request: { ip: string; userAgent: string; email?: string }): SiteVisit {
		const tokenHash = sha256Hex(rawToken);
		const link = this.ctx.db.select().from(shareLinks).where(eq(shareLinks.tokenHash, tokenHash)).get();
		if (!link || link.revokedAt) throw new NotFoundError('Share link');
		const now = this.ctx.now();
		if (link.expiresAt !== null && link.expiresAt < now) throw new CoreError('link_expired', 'This share link has expired', 410);
		// Compare case-insensitively on both sides: links saved before addresses were normalised on
		// create still hold the original casing.
		const allowed = parseJson<string[]>(link.allowedEmailsJson, []).map(normaliseEmail);
		if (allowed.length > 0) {
			if (!request.email || !allowed.includes(normaliseEmail(request.email)))
				throw new CoreError('email_not_allowed', 'This share link is restricted to specific email addresses', 403);
		}
		const visitorHash = hashVisitor(this.ctx.config.siteCookieSecret, request.ip, request.userAgent);
		if (link.maxVisitors !== null) {
			// The cap limits *distinct* visitors; someone who already redeemed may come back.
			const returning = this.ctx.db
				.select({ id: shareRedemptions.id })
				.from(shareRedemptions)
				.where(and(eq(shareRedemptions.shareLinkId, link.id), eq(shareRedemptions.visitorHash, visitorHash)))
				.get();
			const distinctVisitors = returning
				? undefined
				: this.ctx.db
						.select({ count: sql<number>`count(distinct ${shareRedemptions.visitorHash})` })
						.from(shareRedemptions)
						.where(eq(shareRedemptions.shareLinkId, link.id))
						.get();
			if (!returning && (distinctVisitors?.count ?? 0) >= link.maxVisitors)
				throw new CoreError('visitor_limit', 'This share link has reached its visitor limit', 410);
		}

		const redemptionId = `red_${crypto.randomUUID().replace(/-/g, '')}`;
		const expiresAt = now + link.sessionTtlSeconds * 1000;
		const epoch = this.epochOf(link.projectId);
		const changed = this.ctx.sqlite.transaction(() => {
			const result = this.ctx.sqlite.run(
				'UPDATE share_links SET redemptions = redemptions + 1 WHERE id = ? AND (max_redemptions IS NULL OR redemptions < max_redemptions)',
				[link.id],
			);
			if (result.changes === 0) return false;
			this.ctx.sqlite.run(
				'INSERT INTO share_redemptions (id, share_link_id, visitor_hash, email, redeemed_at, expires_at, site_epoch) VALUES (?, ?, ?, ?, ?, ?, ?)',
				[redemptionId, link.id, visitorHash, request.email ?? null, now, expiresAt, epoch],
			);
			return true;
		})();
		if (!changed) throw new CoreError('redemption_limit', 'This share link has reached its redemption limit', 410);

		const project = this.ctx.db.select().from(projects).where(eq(projects.id, link.projectId)).get() as ProjectRow | undefined;
		if (!project) throw new NotFoundError('Project');
		const deployment = link.deploymentId
			? this.ctx.db.select().from(deployments).where(eq(deployments.id, link.deploymentId)).get()
			: undefined;
		const host = deployment?.previewHost ?? `${project.slug}.${this.ctx.config.contentDomain}`;
		return this.mint(
			project,
			host,
			visitorHash,
			'share',
			Math.floor(link.sessionTtlSeconds),
			redemptionId,
			deployment?.id ?? project.productionDeploymentId ?? '',
		);
	}

	/**
	 * Mint a host-bound callback token the agent can verify with the project's site key.
	 *
	 * The token itself is one-time and lives 60 s (DESIGN §6.4): `exp` bounds the callback, `jti`
	 * lets the agent refuse a replay, and `sexp` carries the session expiry the agent copies into
	 * the host-only cookie. A leaked callback URL is therefore useless after one use or a minute.
	 */
	private mint(
		project: ProjectRow,
		host: string,
		subject: string,
		kind: AccessTokenClaims['kind'],
		ttlSeconds: number,
		sessionId?: string,
		deploymentId?: string,
		email?: string | null,
		policyId?: string | null,
	): SiteVisit {
		const siteKey = this.siteKeyFor(project, policyId);
		const now = Math.floor(this.ctx.now() / 1000);
		const sessionExp = now + ttlSeconds;
		const claims = {
			host,
			exp: Math.min(now + CALLBACK_TOKEN_TTL_SECONDS, sessionExp),
			sexp: sessionExp,
			jti: randomToken(16),
			sub: subject,
			kind,
			...(sessionId ? { sid: sessionId } : {}),
			...(email ? { email } : {}),
		};
		const token = signAccessToken(siteKey, claims);
		return {
			host,
			project,
			deploymentId: deploymentId ?? project.productionDeploymentId ?? '',
			token,
			expiresAt: new Date(sessionExp * 1000).toISOString(),
		};
	}

	/** The agent's callback validates the token against the same per-project key. */
	verifySiteToken(
		projectId: string,
		token: string,
		policyId?: string | null,
	): AccessTokenClaims | null {
		const project = this.ctx.db.select().from(projects).where(eq(projects.id, projectId)).get();
		if (!project) return null;
		return verifyAccessToken(this.siteKeyFor(project, policyId), token);
	}

	/**
	 * Revocations agents must enforce. Each one is kept until every session it can affect has
	 * expired on its own: a revoked redemption until its `expiresAt`, a revoked link until
	 * `revokedAt + sessionTtl` (no session minted before revocation can outlive that).
	 */
	revocations(): Array<{ id: string; kind: 'shareLink' | 'session'; revokedAt: string }> {
		const now = this.ctx.now();
		const links = this.ctx.sqlite
			.query<{ id: string; revokedAt: number }, [number]>(
				`SELECT id, revoked_at AS revokedAt FROM share_links
				 WHERE revoked_at IS NOT NULL AND revoked_at + session_ttl_seconds * 1000 > ?`,
			)
			.all(now);
		const sessions = this.ctx.sqlite
			.query<{ id: string; revokedAt: number }, [number]>(
				`SELECT id, revoked_at AS revokedAt FROM share_redemptions
				 WHERE revoked_at IS NOT NULL AND expires_at > ?`,
			)
			.all(now);
		return [
			...links.map((row) => ({ id: row.id, kind: 'shareLink' as const, revokedAt: new Date(row.revokedAt).toISOString() })),
			...sessions.map((row) => ({ id: row.id, kind: 'session' as const, revokedAt: new Date(row.revokedAt).toISOString() })),
		];
	}
}

