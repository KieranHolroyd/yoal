import { redirect } from '@sveltejs/kit';
import { hasPermission, STEP_UP_WINDOW_MS } from '@yoal/contracts';
import { freshUntil, isVerificationFresh, minutesLeft } from '#lib/server/step-up/policy.js';
import { core } from '#lib/server/core.js';
import { contentDomain, features, platformOrigin, sharedDomain } from '#lib/server/config.js';
import { availableUpdate } from '#lib/server/self-update.js';
import { assistantStatus } from '#lib/server/assistant/config.js';
import { listMemberships } from '#lib/server/org-membership.js';
import { kubernetesAreaVisible } from '#lib/server/kubernetes.js';
import type { LayoutServerLoad } from './$types';

/**
 * The dashboard auth guard. Every page below this layout can assume a principal exists;
 * unauthenticated visitors are sent back here after signing in.
 */
export const load: LayoutServerLoad = ({ locals, url, cookies }) => {
	const principal = locals.principal;
	if (!principal && locals.user) {
		// Signed in, but in no org: an invitee who has not accepted yet, or someone whose last org
		// was deleted. That page lists pending invitations and, when policy allows, creates an org.
		redirect(303, '/no-organisation');
	}
	if (!principal) {
		const redirectTo = `${url.pathname}${url.search}`;
		redirect(303, `/login?redirect=${encodeURIComponent(redirectTo)}`);
	}

	let org: { name: string; slug: string } | null = null;
	try {
		org = core.ctx.sqlite
			.query<{ name: string; slug: string }, [string]>(
				'SELECT name, slug FROM organization WHERE id = ?'
			)
			.get(principal.orgId);
	} catch {
		// The auth tables are not ready yet during first boot; the shell can still render.
	}

	const platformHostname = new URL(platformOrigin).hostname;
	const verification = principal.verification;
	const stepUp = verification
		? {
				fresh: isVerificationFresh(verification, Date.now(), STEP_UP_WINDOW_MS),
				class: verification.class,
				strongest: verification.strongest,
				until: freshUntil(verification, STEP_UP_WINDOW_MS),
				minutesLeft: minutesLeft(freshUntil(verification, STEP_UP_WINDOW_MS))
			}
		: null;
	return {
		user: {
			id: principal.userId,
			name: locals.user?.name || locals.user?.email?.split('@')[0] || 'Account',
			email: locals.user?.email ?? null
		},
		org: {
			id: principal.orgId,
			name: org?.name ?? 'Personal',
			slug: org?.slug ?? null
		},
		/** Every org the caller can switch to (IAM.md I5, §8.1); the header's switcher lists these. */
		orgs: listMemberships(principal.userId),
		/** Suspended or scheduled for deletion: the shell shows a banner (docs/ORGANISATIONS.md O10). */
		orgState: core.orgs.view(principal.orgId),
		/** Whether the switcher offers "Create organisation" (O5). */
		canCreateOrg: core.orgs.allowance(principal).allowed,
		role: principal.role,
		/** The session's step-up window, for the user-menu chip (STEP-UP.md §6). */
		stepUp,
		/** Platform policies the UI quotes in copy (Settings → Retention & defaults, Alerts → System alerts). */
		policies: (({ trashDays, logRetentionDays, nodeAlertMinutes, operationHistoryDays }) => ({
			trashDays,
			logRetentionDays,
			nodeAlertMinutes,
			operationHistoryDays
		}))(core.policies.get()),
		/** Platform admins are nudged to Settings → Storage until it is set up or skipped (docs/STORAGE.md §4). */
		storageOnboarding: core.ctx.platformIam.can(principal, 'platform:storage')
			? core.disks.onboardingState()
			: ('done' as const),
		/**
		 * Post-update onboarding for platform admins (docs/WHATS-NEW.md, D212). One settings read
		 * and the catalog filter; the page itself is `/whats-new`.
		 */
		whatsNew: core.ctx.platformIam.canAdminister(principal)
			? core.whatsNew.summary(principal)
			: null,
		/** Unresolved app errors for the sidebar badge. */
		errorCount: (() => {
			try {
				return core.appErrors.unresolvedCount(principal);
			} catch {
				return 0;
			}
		})(),
		permissions: [...principal.permissions].sort(),
		can: {
			createProject: hasPermission(principal, 'project:create'),
			updateProject: hasPermission(principal, 'project:update'),
			deleteProject: hasPermission(principal, 'project:delete'),
			createDeployment: hasPermission(principal, 'deployment:create'),
			promote: hasPermission(principal, 'deployment:promote'),
			rollback: hasPermission(principal, 'deployment:rollback'),
			deleteDeployment: hasPermission(principal, 'deployment:delete'),
			createShareLink: hasPermission(principal, 'shareLink:create'),
			revokeShareLink: hasPermission(principal, 'shareLink:revoke'),
			createBuild: hasPermission(principal, 'build:create'),
			cancelBuild: hasPermission(principal, 'build:cancel'),
			createDomain: hasPermission(principal, 'domain:create'),
			deleteDomain: hasPermission(principal, 'domain:delete'),
			createSecret: hasPermission(principal, 'secret:create'),
			updateSecret: hasPermission(principal, 'secret:update'),
			deleteSecret: hasPermission(principal, 'secret:delete'),
			manageWorkload: hasPermission(principal, 'project:update'),
			/** Fleet capabilities come from the caller's platform bindings, not the Better Auth flag. */
			manageNodes: core.ctx.platformIam.can(principal, 'platform:nodes'),
			viewCapacity: core.ctx.platformIam.canView(principal),
			viewPlatform: core.ctx.platformIam.canView(principal),
			administerPlatform: core.ctx.platformIam.canAdminister(principal),
			configurePlatform:
				core.ctx.platformIam.canAdminister(principal) &&
				hasPermission(principal, 'iam:manage-owners'),
			manageStorage: core.ctx.platformIam.can(principal, 'platform:storage'),
			manageHa: core.ctx.platformIam.can(principal, 'platform:ha'),
			manageUpdates: core.ctx.platformIam.can(principal, 'platform:updates'),
			manageQuotas: core.ctx.platformIam.can(principal, 'platform:quotas'),
			/** Settings → Organisations and creating an org for someone else (docs/ORGANISATIONS.md O11). */
			manageOrgs: core.ctx.platformIam.allows(principal, 'platform:orgs'),
			manageAi: core.ctx.platformIam.allows(principal, 'platform:ai'),
			manageApiKeys: hasPermission(principal, 'apiKey:create'),
			seeMemberEmails: hasPermission(principal, 'iam:read')
		},
		platform: {
			origin: platformOrigin,
			hostname: platformHostname
		},
		contentDomain,
		/** Opt-in tiers the shell offers (docs/OPS.md §2.5). Functions stay hidden until switched on. */
		features: {
			functions: features.FUNCTIONS,
			brokers: features.BROKERS,
			ai: features.AI,
			/** Cron schedules (docs/CRON.md); hidden while `YOAL_FEATURE_CRON` is off. */
			cron: features.CRON,
			email: features.EMAIL,
			/** Shown once a node has the optional component or the org has a cluster (docs/KUBERNETES.md §11). */
			kubernetes: kubernetesAreaVisible(principal, features.KUBERNETES),
			/** A person's own terminal with the CLI (D236), for roles holding `cloudShell:use`. */
			cloudShell: features.CLOUD_SHELL && hasPermission(principal, 'cloudShell:use')
		},
		/** Optional in-dashboard assistant; hidden until an owner configures a provider. */
		assistant: assistantStatus(),
		/** shadcn sidebar persists its collapsed state in this cookie. */
		sidebarOpen: cookies.get('sidebar_state') !== 'false',
		/** Shared-domain mode is warned about persistently (DESIGN §5, D19). */
		sharedDomain,
		/**
		 * Platform admins see an "update available" marker. Streamed (not awaited) so a slow GitHub
		 * check never holds up navigation; the check itself is cached for five minutes.
		 */
		updateAvailable: core.ctx.platformIam.can(principal, 'platform:updates')
			? availableUpdate().catch(() => null)
			: null
	};
};
