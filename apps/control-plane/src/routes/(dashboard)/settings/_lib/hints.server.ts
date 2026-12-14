import { isGuestPrincipal, type Principal } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { backupHealth, configAvailability, currentSection } from '#lib/server/platform-config.js';
import { backupStatus, type BackupStatus } from './backup-status.js';

/** How long a page outside Settings may reuse the last backup check (Platform → Nodes → Capacity & links polls). */
const BACKUP_REUSE_MS = 15_000;
let lastBackup: { at: number; status: Promise<BackupStatus | null> } | null = null;

/**
 * The backup check shells out to systemd, so callers stream it rather than await it. The answer
 * is the same for every owner, so one check serves them all for a few seconds unless `fresh`.
 */
function platformBackups(local: boolean, fresh: boolean): Promise<BackupStatus | null> {
	if (!fresh && lastBackup && Date.now() - lastBackup.at < BACKUP_REUSE_MS)
		return lastBackup.status;
	const status = backupHealth()
		.then((health): BackupStatus =>
			backupStatus({ configured: currentSection('backups').configured, local, health })
		)
		.catch((): BackupStatus | null => null);
	lastBackup = { at: Date.now(), status };
	return status;
}

/** Platform mail leaves through the SMTP relay or, without one, the install's own mail node (D238). */
function emailConfigured(): boolean {
	if (currentSection('email').configured) return true;
	try {
		return core.email.platformMailRoute() !== null;
	} catch {
		return false;
	}
}

/**
 * Small, cheap facts for the Settings and Platform panes: counts beside Members, API keys and
 * Connected apps, and a status dot beside each platform section an owner is expected to set up.
 * One function, because the Platform pane is also open on pages outside the settings layout
 * (Platform → Overview, Nodes and its tabs), and each of those loads returns the same `hints`.
 *
 * `fresh` re-runs the backup check; the settings layout asks for it so the dot beside Platform
 * backups agrees with the page straight after a change.
 */
export function navHints(principal: Principal, { fresh = false } = {}) {
	const sqlite = core.ctx.sqlite;

	const count = (sql: string, ...params: string[]): number | null => {
		try {
			return sqlite.query<{ n: number }, string[]>(sql).get(...params)?.n ?? null;
		} catch {
			// Auth tables may not exist during first boot.
			return null;
		}
	};

	const owner =
		core.ctx.platformIam.canAdminister(principal) && principal.permissions.has('iam:manage-owners');
	const availability = owner ? configAvailability() : null;
	// A guest gets no org-level counts (IAM.md §8.2); their access is per project.
	const guest = isGuestPrincipal(principal);

	return {
		members: guest
			? null
			: count('SELECT COUNT(*) AS n FROM member WHERE organizationId = ?', principal.orgId),
		invitations:
			!guest && principal.permissions.has('member:invite')
				? count(
						`SELECT COUNT(*) AS n FROM invitation
						 WHERE organizationId = ? AND status = 'pending' AND expiresAt > ?`,
						principal.orgId,
						new Date().toISOString()
					)
				: null,
		apiKeys: principal.permissions.has('apiKey:read')
			? count('SELECT COUNT(*) AS n FROM apikey WHERE referenceId = ?', principal.userId)
			: null,
		connectedApps: count(
			'SELECT COUNT(DISTINCT clientId) AS n FROM oauthConsent WHERE userId = ?',
			principal.userId
		),
		platform: owner
			? {
					availability,
					email: emailConfigured(),
					alerts: currentSection('alerts').configured,
					assistant: currentSection('assistant').configured,
					backups: platformBackups(availability === 'local', fresh)
				}
			: null
	};
}
