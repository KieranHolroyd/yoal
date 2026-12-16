import * as z from 'zod';
import {
	secretRefEnvName,
	secretRefSchema,
	workloadEnvSchema,
	workloadSecretRefsSchema,
	type SecretRef,
} from './workload.ts';

/*
 * Deploy runtime UX (D380–D386): per-environment variable overrides, deploy hooks, the health
 * check probe and the "what changes" preview for a promote or rollback.
 */

// ---------------------------------------------------------------- variable overrides (D384)

/**
 * Whose variables a deployment gets. `production` is the project's base variables; `preview` is a
 * deployment that moves no environment pointer (`promote: false` into production); `env:<slug>` is
 * a named environment. The prefix keeps an environment called "preview" from shadowing previews.
 */
export type EnvScope = 'production' | 'preview' | `env:${string}`;

export const envScopeSchema = z
	.string()
	.max(40)
	.refine(
		(value) => value === 'production' || value === 'preview' || /^env:[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/.test(value),
		'Choose production, preview or an environment.',
	)
	.transform((value) => value as EnvScope);

/** The scope a deployment is created with, from the environment it targets and whether it is promoted. */
export function envScopeFor(environment: { slug: string; isProduction: boolean }, promote: boolean): EnvScope {
	if (!environment.isProduction) return `env:${environment.slug}`;
	return promote ? 'production' : 'preview';
}

/** The environment slug an `env:` scope names, else null. */
export function envScopeEnvironment(scope: string | null | undefined): string | null {
	return scope?.startsWith('env:') ? scope.slice(4) : null;
}

/** A readable label: "Production", "Previews" or the environment's name when given. */
export function envScopeLabel(scope: string | null | undefined, environmentName?: string): string {
	if (!scope || scope === 'production') return 'Production';
	if (scope === 'preview') return 'Previews';
	return environmentName ?? envScopeEnvironment(scope) ?? scope;
}

const envNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Variable names are letters, digits and underscores.').max(128);

/**
 * One scope's overrides on top of the base variables. Applied in order: `unset` removes a name (a
 * plain variable, or a secret reference that sets it); `env` sets a plain value; `secrets` sets a
 * reference. A name set here replaces whatever the base had under that name, plain or secret.
 */
export const envOverridesSchema = z.object({
	env: workloadEnvSchema,
	secrets: workloadSecretRefsSchema,
	unset: z.array(envNameSchema).max(256).default([]),
});
export type EnvOverrides = z.infer<typeof envOverridesSchema>;
export type EnvOverridesInput = z.input<typeof envOverridesSchema>;

export const EMPTY_ENV_OVERRIDES: EnvOverrides = Object.freeze({ env: {}, secrets: [], unset: [] }) as EnvOverrides;

/** A save from the Variables view's environment selector: the overrides plus new secret values. */
export const envOverridesSaveSchema = envOverridesSchema.extend({
	scope: envScopeSchema,
	newSecrets: z
		.array(
			z.object({
				name: secretRefSchema.shape.name,
				value: z.string().min(1, 'Secret values cannot be empty.').max(65_536),
			}),
		)
		.max(64)
		.default([]),
});
export type EnvOverridesSave = z.input<typeof envOverridesSaveSchema>;

export function envOverridesEmpty(overrides: EnvOverridesInput | null | undefined): boolean {
	return (
		!overrides ||
		(Object.keys(overrides.env ?? {}).length === 0 && (overrides.secrets ?? []).length === 0 && (overrides.unset ?? []).length === 0)
	);
}

/** Names an override set would apply twice; empty when it is consistent. */
export function envOverridesIssues(overrides: EnvOverrides): string[] {
	const issues: string[] = [];
	const seen = new Map<string, string>();
	const claim = (name: string, what: string) => {
		const before = seen.get(name);
		if (before) issues.push(`${name} is ${before} and ${what} in the same environment. Keep one.`);
		else seen.set(name, what);
	};
	for (const name of overrides.unset) claim(name, 'unset');
	for (const name of Object.keys(overrides.env)) claim(name, 'overridden');
	for (const ref of overrides.secrets) claim(secretRefEnvName(ref), `set by secret ${ref.name}`);
	return issues;
}

/**
 * The variables a scope gets: the base with its overrides applied. Pure, so the control plane, the
 * dashboard's preview and the tests agree. Empty overrides return the base unchanged (same order).
 */
export function applyEnvOverrides(
	base: { env: Record<string, string>; secrets: SecretRef[] },
	overrides: EnvOverrides | null | undefined,
): { env: Record<string, string>; secrets: SecretRef[] } {
	if (!overrides || envOverridesEmpty(overrides)) return { env: base.env, secrets: base.secrets };
	const env: Record<string, string> = { ...base.env };
	let secrets = [...base.secrets];
	const drop = (name: string) => {
		delete env[name];
		secrets = secrets.filter((ref) => ref.name !== name && secretRefEnvName(ref) !== name);
	};
	for (const name of overrides.unset) drop(name);
	for (const [name, value] of Object.entries(overrides.env)) {
		drop(name);
		env[name] = value;
	}
	for (const ref of overrides.secrets) {
		drop(ref.name);
		drop(secretRefEnvName(ref));
		secrets.push(ref);
	}
	return { env, secrets };
}

/** What the Variables view shows for one scope. Values are plain env only; secrets are names. */
export interface EnvScopeView {
	scope: EnvScope;
	label: string;
	/** The environment's host, for named environments. */
	host: string | null;
	overrides: EnvOverrides;
}

// ---------------------------------------------------------------- deploy hooks (D383)

export const deployHookCreateSchema = z.object({
	name: z.string().trim().min(1, 'Name the hook.').max(60),
	/** Git projects: the ref a call builds when it passes no `?ref=`. Absent = the source's branch. */
	ref: z.string().trim().min(1).max(255).optional(),
});
export type DeployHookCreate = z.input<typeof deployHookCreateSchema>;

export interface DeployHookView {
	id: string;
	name: string;
	ref: string | null;
	/** Last four characters of the token. */
	tokenHint: string;
	createdAt: string;
	rotatedAt: string | null;
	lastUsedAt: string | null;
	revokedAt: string | null;
}

/** Returned once, when a hook is minted or rotated: the URL embeds the token. */
export interface DeployHookSecretView extends DeployHookView {
	token: string;
	url: string;
}

/** What a hook call did. */
export interface DeployHookResult {
	kind: 'build' | 'redeploy';
	/** The queued build's id, or the new deployment's id. */
	id: string;
	ref: string | null;
}

/** The path segment that prefixes every hook token, so a leaked one is recognisable. */
export const DEPLOY_HOOK_TOKEN_PREFIX = 'ydh_';

// ---------------------------------------------------------------- health check probe (D382)

export interface HealthCheckResult {
	/** The URL that was requested (the platform route plus the path). */
	url: string;
	path: string;
	/** HTTP status, or null when no response arrived. */
	status: number | null;
	ok: boolean;
	latencyMs: number;
	/** Why it failed, or a note (a protected route answers its sign-in, not the app). */
	message: string | null;
	checkedAt: string;
}

export const healthCheckPathSchema = z.string().startsWith('/', 'Paths start with /.').max(512);

// ---------------------------------------------------------------- promote / rollback preview (D380)

export interface DeploymentChangeSide {
	id: string;
	shortId: string;
	createdAt: string;
	message: string | null;
	commitSha: string | null;
	commitMessage: string | null;
	ref: string | null;
	envScope: string | null;
}

/** What moving an environment from `from` to `to` changes, for the confirm dialog. */
export interface DeploymentChangePreview {
	environment: { slug: string; name: string; isProduction: boolean };
	/** The deployment the environment serves now; null when it serves nothing. */
	from: DeploymentChangeSide | null;
	to: DeploymentChangeSide;
	/** True when `to` is older than `from` (a rollback). */
	backwards: boolean;
	/** A compare link for the commit range when the forge has one. */
	compareUrl: string | null;
	/** Runtime spec fields that differ (`port`, `image`, `memoryMb`, …), as readable strings. */
	spec: Array<{ field: string; from: string | null; to: string | null }>;
	/** Variable names only, never values. */
	env: { added: string[]; removed: string[]; changed: string[] };
	secrets: { added: string[]; removed: string[] };
	/** The release (code) differs. */
	releaseChanged: boolean;
}
