/**
 * Plain-language labels for every permission, and the details an actionable 403 carries (D480).
 *
 * A refusal used to say only "Missing permission secret:create (no-binding)". People do not know
 * the permission strings, so a 403 now also names what the permission lets you do, which built-in
 * roles include it, the caller's current role, and, when the cause is step-up, that verifying again
 * is the fix. The dashboard shows the same text and offers "Request access", which files a
 * just-in-time access request (IAM.md I22) for the narrowest built-in role that grants it.
 *
 * The label map is a `Record<Permission, string>`, so adding a permission to the catalog without a
 * label fails the type check. Labels complete the sentence "You can't …" and "… lets you …".
 */
import type { Permission } from './catalog.ts';
import type { ResourceRef, ScopeRef } from './authorize.ts';

export const permissionLabels: Record<Permission, string> = {
	'org:read': 'view the organisation',
	'org:update': 'rename and edit the organisation',
	'org:delete': 'delete the organisation',
	'org:transfer': 'transfer the organisation to another owner',

	'iam:read': 'view roles, bindings and members’ access',
	'iam:manage-roles': 'create and edit custom roles',
	'iam:manage-bindings': 'grant and remove access',
	'iam:manage-groups': 'manage groups',
	'iam:manage-owners': 'add and remove owners',
	'iam:manage-guardrails': 'manage guardrails',
	'iam:review': 'run access reviews',

	'serviceAccount:create': 'create service accounts',
	'serviceAccount:read': 'view service accounts',
	'serviceAccount:update': 'edit service accounts',
	'serviceAccount:delete': 'delete service accounts',
	'serviceAccount:impersonate': 'act as a service account',
	'serviceAccount:manage-keys': 'create and revoke service-account keys',

	'accessKey:create': 'create access keys',
	'accessKey:read': 'view your access keys',
	'accessKey:revoke': 'revoke your access keys',
	'accessKey:read-all': 'view everyone’s access keys',
	'accessKey:revoke-any': 'revoke anyone’s access keys',

	'apiKey:create': 'create API keys',
	'apiKey:read': 'view API keys',
	'apiKey:revoke': 'revoke API keys',

	'federation:create': 'add workload federation trusts',
	'federation:read': 'view workload federation trusts',
	'federation:update': 'edit workload federation trusts',
	'federation:delete': 'delete workload federation trusts',

	'sso:read': 'view single sign-on and the sign-in policy',
	'sso:manage': 'configure single sign-on, SCIM and the sign-in policy',

	'audit:read': 'read the audit log',
	'audit:export': 'export the audit log',

	'member:invite': 'invite members',
	'member:update-role': 'change members’ roles',
	'member:remove': 'remove members',

	'environment:create': 'create environments',
	'environment:read': 'view environments',
	'environment:update': 'edit environments',
	'environment:delete': 'delete environments',
	'environment:approve': 'approve deployments to protected environments',

	'pipeline:read': 'view pipelines and their runs',
	'pipeline:dispatch': 'start pipeline runs',
	'pipeline:cancel': 'cancel pipeline runs',
	'pipeline:manage': 'connect and configure pipeline repositories',
	'pipeline:approve': 'approve pipeline jobs',

	'project:create': 'create projects',
	'project:read': 'view projects',
	'project:update': 'change project settings',
	'project:delete': 'delete projects',

	'deployment:create': 'deploy',
	'deployment:read': 'view deployments',
	'deployment:promote': 'promote deployments to production',
	'deployment:rollback': 'roll back deployments',
	'deployment:delete': 'delete deployments',

	'domain:create': 'add domains',
	'domain:read': 'view domains',
	'domain:delete': 'remove domains',

	'secret:create': 'add secrets and environment variables',
	'secret:read-metadata': 'see which secrets exist (never their values)',
	'secret:update': 'change secrets and environment variables',
	'secret:delete': 'delete secrets and environment variables',

	'build:create': 'start builds',
	'build:read': 'view builds and build logs',
	'build:cancel': 'cancel builds',

	'database:create': 'create databases',
	'database:read': 'view databases',
	'database:update': 'change database settings',
	'database:delete': 'delete databases',
	'database:credentials': 'reveal database passwords and connection URLs',
	'database:console': 'open the database studio',
	'database:expose': 'open a database to the internet',

	'storage:create': 'create buckets',
	'storage:read': 'view buckets',
	'storage:update': 'change bucket settings',
	'storage:delete': 'delete buckets',
	'storage:credentials': 'reveal storage access keys',

	'broker:create': 'create queues and brokers',
	'broker:read': 'view queues and brokers',
	'broker:update': 'change queue and broker settings',
	'broker:delete': 'delete queues and brokers',
	'broker:credentials': 'reveal broker credentials',

	'ai:read': 'view AI usage and endpoints',
	'ai:invoke': 'call AI models',
	'aiServer:create': 'create AI model servers',
	'aiServer:read': 'view AI model servers',
	'aiServer:update': 'change AI model servers',
	'aiServer:delete': 'delete AI model servers',
	'aiServer:expose': 'open an AI model server to public access',
	'aiModel:create': 'add AI models',
	'aiModel:read': 'view AI models',
	'aiModel:delete': 'remove AI models',
	'aiPolicy:read': 'view AI policies',
	'aiPolicy:update': 'change AI policies',

	'kubernetes:create': 'create Kubernetes clusters',
	'kubernetes:read': 'view Kubernetes clusters',
	'kubernetes:update': 'change Kubernetes clusters',
	'kubernetes:delete': 'delete Kubernetes clusters',
	'kubernetes:view': 'read resources inside Kubernetes clusters',
	'kubernetes:edit': 'change resources inside Kubernetes clusters',
	'kubernetes:admin': 'act as cluster-admin inside Kubernetes clusters',
	'kubernetes:credentials': 'download the break-glass Kubernetes admin certificate',

	'email:read': 'view email domains and messages',
	'email:send': 'send email',
	'email:update': 'change email settings',
	'email:delete': 'delete email domains',
	'email:credentials': 'reveal SMTP credentials',
	'email:inbox': 'read and delete received email',

	'shareLink:create': 'create share links',
	'shareLink:read': 'view share links',
	'shareLink:revoke': 'revoke share links',

	'logs:read': 'read logs',
	'logs:query': 'run advanced log queries',
	'logs:configure': 'change log retention, quotas and ingest rules',

	'logQuery:create': 'save log queries',
	'logQuery:read': 'view saved log queries',
	'logQuery:update': 'edit saved log queries',
	'logQuery:delete': 'delete saved log queries',
	'logQuery:manage': 'edit and delete other people’s saved log queries',

	'container:inspect': 'inspect running containers',
	'container:files': 'browse files inside containers',
	'container:exec': 'open a shell inside containers',

	'cloudShell:use': 'open a cloud shell',

	'image:pull': 'pull container images',
	'image:push': 'push container images',
	'image:delete': 'delete container images',
	'image:credentials': 'manage registry credentials',

	'metrics:read': 'view metrics',

	'alert:create': 'create alert rules',
	'alert:read': 'view alerts',
	'alert:update': 'change alert rules',
	'alert:delete': 'delete alert rules',
	'alert:acknowledge': 'acknowledge alerts',

	'logDrain:create': 'create log drains',
	'logDrain:read': 'view log drains',
	'logDrain:update': 'change log drains',
	'logDrain:delete': 'delete log drains',

	'cron:create': 'create cron schedules',
	'cron:read': 'view cron schedules',
	'cron:update': 'change, run and pause cron schedules',
	'cron:delete': 'delete cron schedules',

	'dashboard:create': 'create dashboards',
	'dashboard:read': 'view dashboards',
	'dashboard:update': 'edit dashboards',
	'dashboard:delete': 'delete dashboards',

	'volume:create': 'create volumes',
	'volume:read': 'view volumes',
	'volume:update': 'change volumes',
	'volume:delete': 'delete volumes',

	'userPool:create': 'create user pools',
	'userPool:read': 'view user pools',
	'userPool:update': 'change user pools',
	'userPool:delete': 'delete user pools',
	'userPool:credentials': 'reveal user-pool client secrets',
	'userPool:manage-users': 'manage the users in user pools',
	'userPool:impersonate-user': 'sign in as a user-pool user',

	'accessPolicy:create': 'create access policies',
	'accessPolicy:read': 'view access policies',
	'accessPolicy:update': 'change access policies',
	'accessPolicy:delete': 'delete access policies',
};

/** Platform permissions (IAM.md I24) are held by platform administrators, never by an org role. */
const platformLabels: Record<string, string> = {
	'platform:read': 'view platform settings',
	'platform:nodes': 'manage nodes',
	'platform:drain': 'drain nodes',
	'platform:storage': 'manage platform storage',
	'platform:ha': 'change high availability',
	'platform:updates': 'update Yoal',
	'platform:maintenance': 'run platform maintenance',
	'platform:settings': 'change platform settings',
	'platform:domains': 'manage platform domains',
	'platform:quotas': 'manage quotas',
	'platform:orgs': 'manage organisations on this install',
	'platform:ai': 'manage platform AI',
};

/** The plain label, or the permission itself for a string the catalog does not know. */
export function permissionLabel(permission: string): string {
	return (
		(permissionLabels as Record<string, string>)[permission] ??
		platformLabels[permission] ??
		(permission.startsWith('platform:') ? 'administer the platform' : permission)
	);
}

/** The built-in org roles, narrowest first. `guest` grants nothing at org scope (IAM.md §8.2). */
export const BUILT_IN_ROLE_ORDER = ['viewer', 'deployer', 'admin', 'owner'] as const;
export type BuiltInGrantingRole = (typeof BUILT_IN_ROLE_ORDER)[number];

/** Why a permission was refused. Mirrors the engine's `DecisionReason` plus the token rule. */
export type ForbiddenReason =
	| 'no-binding'
	| 'guardrail'
	| 'restricted'
	| 'expired'
	| 'condition'
	| 'session-only'
	| 'step-up'
	| (string & {});

/** A just-in-time request the dashboard can file in one click (IAM.md I22, §9.4). */
export interface RequestAccessSuggestion {
	roleId: BuiltInGrantingRole;
	scope: { type: 'org' } | { type: 'project'; id: string };
	durationSeconds: number;
	reason: string;
}

/** The extra fields of a 403 body. `error` and `message` stay as they are. */
export interface ForbiddenDetails {
	permission: string;
	/** What the permission lets you do, e.g. "add secrets and environment variables". */
	label: string;
	/** Built-in roles that include the permission, narrowest first. */
	grantedBy: BuiltInGrantingRole[];
	/** The caller's current org role, when known. */
	role?: string;
	reason?: ForbiddenReason;
	/** The fix is to verify again (step-up), not to get more access. */
	verifyAgain?: boolean;
	/** API keys and MCP clients cannot do this; a person must use the dashboard. */
	sessionOnly?: boolean;
	/** Present when asking an admin for access could help. */
	requestAccess?: RequestAccessSuggestion;
	/** One sentence for people: what to do next. */
	hint: string;
}

/** Four hours: long enough for the task at hand, well under the org maximum (8 h). */
export const REQUEST_ACCESS_DEFAULT_SECONDS = 4 * 60 * 60;

/** The project a refused resource belongs to, so a request can be narrower than the whole org. */
export function requestScopeFor(
	resource: ResourceRef | ScopeRef | undefined,
): RequestAccessSuggestion['scope'] {
	if (!resource) return { type: 'org' };
	if (resource.type === 'project' && 'id' in resource && resource.id)
		return { type: 'project', id: resource.id };
	const projectId = 'projectId' in resource ? resource.projectId : undefined;
	if (projectId) return { type: 'project', id: projectId };
	return { type: 'org' };
}

/** Join role names for a sentence: "deployer, admin and owner". */
function listRoles(names: readonly string[]): string {
	if (names.length <= 1) return names[0] ?? '';
	return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * Build the details of a refusal. `rolePermissions` is the built-in role table (`roles` in
 * permissions.ts); it is a parameter so this module does not import the role table and create a
 * cycle with the catalog.
 */
export function forbiddenDetails(
	input: {
		permission: string;
		role?: string;
		reason?: ForbiddenReason;
		resource?: ResourceRef | ScopeRef;
	},
	rolePermissions: Record<string, readonly string[]>,
): ForbiddenDetails {
	const { permission, role, reason } = input;
	const label = permissionLabel(permission);
	const grantedBy = BUILT_IN_ROLE_ORDER.filter((name) =>
		(rolePermissions[name] ?? []).includes(permission),
	);
	const base = { permission, label, grantedBy, ...(role ? { role } : {}), ...(reason ? { reason } : {}) };

	// Older call sites explain the refusal in a sentence; that sentence is the whole story.
	if (reason && /\s/.test(reason))
		return { ...base, hint: `You can’t ${label}: ${reason.replace(/\.$/, '')}.` };
	if (permission.startsWith('platform:'))
		return {
			...base,
			hint: `You can’t ${label}: only a platform administrator can, from their own dashboard session.`,
		};
	if (reason === 'step-up')
		return {
			...base,
			verifyAgain: true,
			hint: `To ${label}, verify it’s you again (passkey, authenticator code or password), then retry.`,
		};
	if (reason === 'session-only')
		return {
			...base,
			sessionOnly: true,
			hint: `API keys and MCP clients can’t ${label}: it needs a person to verify in the dashboard. Do it from the dashboard instead.`,
		};

	const lines: string[] = [];
	const roleHolds = role ? grantedBy.includes(role as BuiltInGrantingRole) : false;
	if (reason === 'guardrail') lines.push('An organisation guardrail blocks it.');
	else if (reason === 'restricted')
		lines.push('This key or token was not granted it, even though your role may include it.');
	else if (reason === 'expired') lines.push('Your time-limited access has ended.');
	else if (reason === 'condition') lines.push('A condition on your access (time, network or verification) is not met.');
	if (grantedBy.length > 0 && !roleHolds) {
		const holders = `The ${listRoles(grantedBy)} role${grantedBy.length > 1 ? 's include' : ' includes'} it`;
		lines.push(role ? `Your role is ${role}. ${holders}.` : `${holders}.`);
	} else if (grantedBy.length === 0) {
		lines.push('No built-in role includes it; an admin can grant it with a custom role.');
	}

	// A guardrail or a key restriction is not fixed by a bigger role, so do not suggest one.
	const canRequest =
		reason !== 'guardrail' && reason !== 'restricted' && grantedBy.length > 0 && !roleHolds;
	const narrowest = grantedBy[0];
	const requestAccess =
		canRequest && narrowest
			? {
					roleId: narrowest,
					scope: requestScopeFor(input.resource),
					durationSeconds: REQUEST_ACCESS_DEFAULT_SECONDS,
					reason: `Needed to ${label} (${permission}).`,
				}
			: undefined;
	if (requestAccess) lines.push('Ask an admin, or use Request access.');

	return {
		...base,
		...(requestAccess ? { requestAccess } : {}),
		hint: `You can’t ${label}. ${lines.join(' ')}`.trim(),
	};
}

/** The one-line message for logs and plain clients; keeps the permission string in it. */
export function forbiddenMessage(details: ForbiddenDetails): string {
	return `Missing permission ${details.permission}${details.reason ? ` (${details.reason})` : ''}: ${details.hint}`;
}
