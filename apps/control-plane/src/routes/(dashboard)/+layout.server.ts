import { redirect } from '@sveltejs/kit';
import { hasPermission, STEP_UP_WINDOW_MS } from '@yoal/contracts';
import { freshUntil, isVerificationFresh, minutesLeft } from '#lib/server/step-up/policy.js';
import { core } from '#lib/server/core.js';
import { contentDomain, features, platformOrigin } from '#lib/server/config.js';
import { assistantStatus } from '#lib/server/assistant/config.js';
import { listMemberships } from '#lib/server/org-membership.js';
import { kubernetesAreaVisible } from '#lib/server/kubernetes.js';
import type { LayoutServerLoad } from './$types';
import { PINS_COOKIE, parsePins } from './_lib/nav/pins.js';
import { SECTIONS } from './settings/_lib/sections.js';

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
	/** HA mode (D519): read once per request from the cached cluster configuration. */
	const haMode = core.ctx.cluster.haModeEnabled();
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
		/** Every org the caller can switch to (IAM.md I5, §8.1); the sidebar's switcher lists these. */
		orgs: listMemberships(principal.userId),
		/**
		 * Standing notices for the banner strip's first paint (docs/NOTIFICATIONS.md §4): an org
		 * suspended or being deleted (ORGANISATIONS.md O10), storage setup, shared-domain mode, an
		 * update. Streamed so a slow update check never holds up navigation; the bell's live stream
		 * takes over once it connects.
		 */
		notices: core.inbox.notices.forPrincipal(principal).catch(() => []),
		/** Whether the switcher offers "Create organisation" (O5). */
		canCreateOrg: core.orgs.allowance(principal).allowed,
		role: principal.role,
		/** The session's step-up window, for the user-menu chip (STEP-UP.md §6). */
		stepUp,
		/** Platform policies the UI quotes in copy (Platform → Retention & defaults, Alerts → System alerts). */
		policies: (({ trashDays, logRetentionDays, nodeAlertMinutes, operationHistoryDays }) => ({
			trashDays,
			logRetentionDays,
			nodeAlertMinutes,
			operationHistoryDays
		}))(core.policies.get()),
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
			/** Platform → High availability and every HA control; hidden while HA mode is off (D519). */
			manageHa: haMode && core.ctx.platformIam.can(principal, 'platform:ha'),
			manageUpdates: core.ctx.platformIam.can(principal, 'platform:updates'),
			manageQuotas: core.ctx.platformIam.can(principal, 'platform:quotas'),
			/** Platform → Organisations and creating an org for someone else (docs/ORGANISATIONS.md O11). */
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
			cloudShell: features.CLOUD_SHELL && hasPermission(principal, 'cloudShell:use'),
			/**
			 * HA mode (D519, Platform → Clustering): off, every HA page, card, badge and control is
			 * hidden, so a single-host install never sees high availability.
			 */
			ha: haMode
		},
		/** Optional in-dashboard assistant; hidden until an owner configures a provider. */
		assistant: assistantStatus(),
		/** Whether page openings are counted on this install (D527, Platform → Usage reporting). */
		countOpenings: core.pageOpenings.counting(),
		/** shadcn sidebar persists its collapsed state in this cookie. */
		sidebarOpen: cookies.get('sidebar_state') !== 'false',
		/**
		 * Pinned sidebar entries (D317), read here so the first paint draws them. The cookie is
		 * untrusted: only known section ids and same-origin paths survive (`_lib/nav/pins.ts`).
		 */
		navPins: parsePins(
			cookies.get(PINS_COOKIE),
			SECTIONS.map((entry) => entry.id)
		)
	};
};
