/**
 * Named internal actors (IAM.md §7.1, I3).
 *
 * A system principal is in-process: it never reaches a surface and proves nothing. Instead of
 * borrowing an org owner's permissions, each one gets the fixed, least-privilege set its flow
 * uses. The permissions here are the whole grant; `buildSystemPrincipal` in `@yoal/core` copies
 * them verbatim rather than capping them by a role.
 *
 * Add a name only when a call site needs one, and grant exactly what that path checks.
 */
import type { Permission } from './catalog.ts';

export interface SystemPrincipalSpec {
	name: string;
	description: string;
	permissions: readonly Permission[];
}

export const systemPrincipals = {
	'system:alerts': {
		name: 'system:alerts',
		description: 'Resolves project, database, storage and broker names and runs alert queries, including log alerts (docs/LOGS.md §9.1).',
		// Log alerts read the rule's scopes through the Logs Explorer; `logs:query` runs `| stats` and `| patterns`.
		permissions: ['project:read', 'database:read', 'storage:read', 'broker:read', 'metrics:read', 'logs:read', 'logs:query'],
	},
	'system:failover': {
		name: 'system:failover',
		description: 'Fails over database replicas and workload replicas across nodes.',
		// The controller records its own audit rows and drives the handlers directly; the reads cover
		// the database and workload resources it inspects.
		permissions: ['database:read', 'deployment:read'],
	},
	'system:failover-drill': {
		name: 'system:failover-drill',
		description: "Runs the later steps of a failover drill on its disposable database: the promotion after the commit probe answers (H43, D306).",
		// `DatabaseReplicaService.promote` checks `database:update` on the disposable drill target.
		permissions: ['database:read', 'database:update'],
	},
	'system:drain': {
		name: 'system:drain',
		description: 'Moves database replicas and primaries off a draining node: adds a replica elsewhere, removes the old one, switches a primary over.',
		// `DatabaseReplicaService.add`/`remove` and `DatabaseMemberService.switchover` check `database:update`.
		permissions: ['database:read', 'database:update'],
	},
	'system:ha-mode': {
		name: 'system:ha-mode',
		description: 'Disarms automatic failover and synchronous durability on every database when HA mode is turned off (D519).',
		// `DatabaseFailoverPolicyService.disarm` and `DatabaseMemberService.setDurability` check `database:update`.
		permissions: ['database:read', 'database:update'],
	},
	'system:cloud-shell': {
		name: 'system:cloud-shell',
		description: "Stops idle cloud shells and revokes the access key each one's CLI signed in with.",
		// It revokes only the key it minted for the shell (`AccessKeyService.revokeManaged`) and
		// records its own audit rows; no org permission is needed for that.
		permissions: [],
	},
	'system:public-access': {
		name: 'system:public-access',
		description: 'Turns off database public access whose expiry has passed (D241).',
		// It updates the row directly and records its own audit row; no org permission is needed.
		permissions: [],
	},
	'system:rollout': {
		name: 'system:rollout',
		description: 'Puts the previous release back when a rollout fails.',
		// It acts through the deployment service directly and records its own audit row.
		permissions: ['project:read', 'deployment:read'],
	},
	'system:relocation': {
		name: 'system:relocation',
		description: 'Moves an app to another node together with its app volumes: snapshots them, restores them on the target and re-points the app.',
		permissions: ['project:read', 'project:update', 'deployment:read'],
	},
	'system:status-pages': {
		name: 'system:status-pages',
		description: 'Republishes an org status page as a static release when a component changes state (docs/ALERTS.md §12, D425).',
		// The page's own static project: `deployEntries` checks `deployment:create`; reads find the project.
		permissions: ['project:read', 'deployment:create'],
	},
	'system:registry-autodeploy': {
		name: 'system:registry-autodeploy',
		description: 'Deploys a project when its linked registry tag is pushed.',
		// `deployImage` creates a deployment and saves the image into the workload spec.
		permissions: ['deployment:create', 'project:update'],
	},
	'system:registry-storage': {
		name: 'system:registry-storage',
		description: "Provisions the registry's own RustFS instance, bucket and scoped key.",
		// Only the identity the platform registry uses to wire its managed S3 backend; the key it
		// creates is read-write on the registry's bucket and nothing else.
		permissions: ['storage:create', 'storage:read', 'storage:update'],
	},
	'system:pipeline-deploy': {
		name: 'system:pipeline-deploy',
		description: 'Deploys a linked project from a trusted pipeline run.',
		// `startDeploy` creates deployments and, for image deploys, updates the workload spec;
		// `finalizeDeploy` only creates deployments.
		permissions: ['deployment:create', 'project:update'],
	},
	'system:deploy-hook': {
		name: 'system:deploy-hook',
		description: "Runs a project's deploy hook (D383): queues a git build, or redeploys what an environment serves.",
		// `BuildService.enqueue` checks `build:create`; `DeploymentService.redeploy` checks
		// `deployment:create` and, through planning, nothing more.
		permissions: ['project:read', 'build:create', 'deployment:create', 'deployment:read'],
	},
	'system:email-delivery': {
		name: 'system:email-delivery',
		description: 'Pauses sending on reputation limits and verifies sandbox recipients.',
		// Neither path checks a permission today (both write the row directly and then audit); the
		// grant mirrors the "email sending/update" actions they perform.
		permissions: ['email:send', 'email:update'],
	},
	'system:pr-preview': {
		name: 'system:pr-preview',
		description: 'Creates, builds and tears down pull request previews: environments, preview apps and branch databases (D400–D409).',
		// Environments and preview apps (`project:create/update/delete`), their builds and deployments,
		// and branch databases restored from the parent's backups, attached and dropped on close.
		permissions: [
			'project:read',
			'project:create',
			'project:update',
			'project:delete',
			'build:create',
			'deployment:create',
			'deployment:delete',
			'database:read',
			'database:create',
			'database:update',
			'database:delete',
		],
	},
	'system:build-claim': {
		name: 'system:build-claim',
		description: 'Finalizes a claimed build into a deployment and reports the result.',
		// The builder node reports a finished build; the only permissioned call is `deployEntries`.
		permissions: ['deployment:create'],
	},
	'system:member-sync': {
		name: 'system:member-sync',
		description: 'Creates the org binding that mirrors a member role on first use.',
		// The engine writes `iam_bindings` rows directly; this is the permission that write stands for.
		permissions: ['iam:manage-bindings'],
	},
	'system:usage-analytics': {
		name: 'system:usage-analytics',
		description: 'Records each opt-in usage ping in the audit log.',
		// The ping path reads counts directly and calls no permissioned service.
		permissions: [],
	},
	'system:backup-verify': {
		name: 'system:backup-verify',
		description: "Proves database backups restore (D414): restores the newest good backup into a scratch copy, checks it, then deletes and purges the copy.",
		// `restoreBackup` checks `database:create` and reads the source; the scratch copy is removed
		// with `delete` + `purgeNow`.
		permissions: ['database:read', 'database:create', 'database:delete'],
	},
	'system:org-purge': {
		name: 'system:org-purge',
		description: "Tears down a deleted organisation once its grace period ends: every project, then each org resource through its own service (docs/ORGANISATIONS.md O9).",
		// Exactly the checks the teardown paths make: project purge, then delete + purge-now for each
		// node-backed resource, user pools and email domains, and registry tags.
		permissions: [
			'project:read',
			'project:delete',
			'database:read',
			'database:delete',
			'storage:read',
			'storage:delete',
			'broker:read',
			'broker:delete',
			'kubernetes:read',
			'kubernetes:delete',
			'userPool:read',
			'userPool:delete',
			'email:read',
			'email:delete',
			'image:delete',
		],
	},
	'system:whats-new': {
		name: 'system:whats-new',
		description: 'Seed the post-update onboarding ledger when setup completes.',
		// The ledger is one settings row; no permissioned service is called.
		permissions: [],
	},
} as const satisfies Record<string, SystemPrincipalSpec>;

export function systemPermissions(name: keyof typeof systemPrincipals): readonly Permission[] {
	return systemPrincipals[name].permissions;
}
