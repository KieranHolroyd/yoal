import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { core } from '../core';
import {
	declined,
	mintConfirmation,
	requires,
	requiresWith,
	run,
	text,
	verifyConfirmation,
	type McpToolContext,
	type ToolScopeChallenge,
} from './registry';

/** Secret names as the core service accepts them (`SecretService.set`). */
const SECRET_NAME = /^[A-Z][A-Z0-9_]*$/;
/** The largest value `set_secret` takes: env vars and small files, not blobs. */
export const SECRET_VALUE_MAX_BYTES = 64 * 1024;

const projectInput = z.string().min(1).describe('Project slug');
const nameInput = z
	.string()
	.min(1)
	.max(128)
	.regex(SECRET_NAME, 'Secret names are UPPER_SNAKE_CASE: a capital letter, then capitals, digits and underscores.')
	.describe('Secret name, UPPER_SNAKE_CASE (e.g. STRIPE_API_KEY); it becomes the env var name');

/**
 * Project app secrets over MCP (DESIGN §7, D350): write-only values, metadata-only reads.
 *
 * The same core `SecretService` and the same permissions as REST `/api/v1/secrets`: listing needs
 * `secret:read-metadata`, a new name `secret:create`, a new version of a live one `secret:update`
 * and a delete `secret:delete`. Only project-scoped secrets are written here; organisation-wide
 * secrets stay on the dashboard, REST and CLI. No result ever carries a value, and the audit entry
 * (`mcp.set_secret`) records `value` as redacted (registry `WRITE_ONLY_ARGS`).
 */
export function registerSecretTools({ tool, principal, era }: McpToolContext): void {
	/** The live versions of one name in one project's own scope, newest first. */
	const projectVersions = (projectId: string, name: string) =>
		core.secrets
			.list(principal, { projectId })
			.filter((secret) => secret.name === name)
			.sort((a, b) => b.version - a.version);

	/** Whether the project's spec references the name (a function binding is not checked). */
	const referencedBy = (row: ReturnType<typeof core.projects.requireRow>, name: string): boolean => {
		try {
			return (core.workloads.projectSpec(row)?.secrets ?? []).some((ref) => ref.name === name);
		} catch {
			return false;
		}
	};

	tool(
		'list_secrets',
		{
			title: 'List secrets',
			description:
				'List the secrets a project\'s app can use: its own and the organisation\'s, names and metadata only (values are never returned over MCP). ' +
				'One row per name with the latest version, how many versions are live, its scope (`project` or `org`) and whether the project secret ' +
				'shadows an organisation one of the same name (`shadowsOrg`). `referenced` says whether the workload spec names it (see get_workload). Read-only.',
			inputSchema: z.object({ project: projectInput }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('secret:read-metadata', 'project:read'),
		},
		async ({ project }) =>
			run(() => {
				const row = core.projects.requireRow(principal, project);
				const rows = core.secrets.list(principal, { visibleTo: row.id });
				const byKey = new Map<string, { name: string; type: string; scope: 'project' | 'org'; version: number; versions: number; updatedAt: string }>();
				for (const secret of rows) {
					const scope = secret.projectId === null ? 'org' : 'project';
					const key = `${scope}:${secret.name}`;
					const seen = byKey.get(key);
					if (!seen) {
						byKey.set(key, { name: secret.name, type: secret.type, scope, version: secret.version, versions: 1, updatedAt: secret.createdAt });
						continue;
					}
					seen.versions += 1;
					if (secret.version > seen.version) {
						seen.version = secret.version;
						seen.type = secret.type;
						seen.updatedAt = secret.createdAt;
					}
				}
				const entries = [...byKey.values()];
				const projectNames = new Set(entries.filter((entry) => entry.scope === 'project').map((entry) => entry.name));
				const orgNames = new Set(entries.filter((entry) => entry.scope === 'org').map((entry) => entry.name));
				return {
					project,
					secrets: entries
						.map((entry) => ({
							...entry,
							...(entry.scope === 'project' ? { shadowsOrg: orgNames.has(entry.name) } : { shadowedByProject: projectNames.has(entry.name) }),
							referenced: referencedBy(row, entry.name),
						}))
						.sort((a, b) => a.name.localeCompare(b.name) || a.scope.localeCompare(b.scope)),
					nextSteps: [
						'set_secret stores a new value for a project secret; delete_secret removes one. Organisation-wide secrets are managed in the dashboard, REST or CLI.',
					],
				};
			}),
	);

	/**
	 * The REST rule: `secret:create` for a new name, `secret:update` for a new version of a live
	 * one, decided from the call's arguments. `tools/list` offers the tool to principals who can
	 * create secrets; the service checks the exact permission again.
	 */
	const setSecretScopes: ToolScopeChallenge = requiresWith(['project:read'], (args) => {
		try {
			const row = core.projects.requireRow(principal, String(args.project ?? ''));
			return [core.secrets.latest(principal.orgId, row.id, String(args.name ?? '')) ? 'secret:update' : 'secret:create'];
		} catch {
			return ['secret:create'];
		}
	});
	setSecretScopes.permissions = ['project:read', 'secret:create'];

	tool(
		'set_secret',
		{
			title: 'Set secret',
			description:
				'Store a secret value for a project\'s app (write-only: the value is encrypted and never returned or written to the audit log). ' +
				'A new name creates the secret (needs secret:create); an existing project secret gets a new version that REPLACES the value in use ' +
				'(needs secret:update; older versions stay for deployments that pin them). Apps that reference the name restart with the new value. ' +
				'It shadows an organisation secret of the same name for this project. The app reads it only once its workload spec references the name: ' +
				'list_secrets shows `referenced`, and set_workload (which replaces the whole spec) adds the reference. ' +
				'Only ask for a value the user gave you; never invent or echo one.',
			inputSchema: z.object({
				project: projectInput,
				name: nameInput,
				value: z
					.string()
					.max(SECRET_VALUE_MAX_BYTES)
					.describe('The secret value. Write-only: it is never shown again, by any tool'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: setSecretScopes,
		},
		async ({ project, name, value }) =>
			run(async () => {
				const row = core.projects.requireRow(principal, project);
				if (new TextEncoder().encode(value).length > SECRET_VALUE_MAX_BYTES)
					throw new Error(`Secret values are at most ${SECRET_VALUE_MAX_BYTES / 1024} KiB.`);
				const saved = await core.secrets.set(principal, { name, value, projectId: row.id, type: 'secret' });
				const referenced = referencedBy(row, name);
				return {
					project,
					name: saved.name,
					version: saved.version,
					created: saved.version === 1,
					referenced,
					nextSteps: [
						referenced
							? `The app references ${name}; it restarts with version ${saved.version}.`
							: `The app does not reference ${name} yet. Add { name: "${name}" } to \`secrets\` with set_workload (read the spec with get_workload first: set_workload replaces all of it).`,
					],
				};
			}),
	);

	tool(
		'delete_secret',
		{
			title: 'Delete secret',
			description:
				'Delete a project secret: every live version of the name in the project\'s own scope. Requires confirmation. ' +
				'Apps that reference it restart without it, unless an organisation secret of the same name exists, which then applies. ' +
				'Refused when the project has no secret of that name; organisation-wide secrets are deleted in the dashboard, REST or CLI. ' +
				'To change a value, use set_secret instead.',
			inputSchema: z.object({ project: projectInput, name: nameInput }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('secret:delete', 'project:read'),
		},
		async ({ project, name }, ctx) => {
			const target = `${project}/${name}`;
			const remove = () =>
				run(async () => {
					const row = core.projects.requireRow(principal, project);
					const versions = projectVersions(row.id, name);
					if (versions.length === 0)
						throw new Error(`Project ${project} has no secret named ${name}; see list_secrets.`);
					for (const secret of versions) await core.secrets.delete(principal, secret.id);
					return {
						ok: true,
						project,
						name,
						deletedVersions: versions.map((secret) => secret.version),
						fallsBackToOrg: core.secrets.resolve(principal.orgId, row.id, name)?.scope === 'org',
					};
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Deleting secret ${name} needs your confirmation, which this MCP client can't show. ` +
							`Delete it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/projects/${project}`,
					),
				};
			const key = `confirm_delete_secret:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'delete_secret', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: secret ${name} was not deleted (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let versions: number;
				let referenced: boolean;
				try {
					const row = core.projects.requireRow(principal, project);
					versions = projectVersions(row.id, name).length;
					referenced = referencedBy(row, name);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (versions === 0)
					return { isError: true, ...text(`Project ${project} has no secret named ${name}; see list_secrets.`) };
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Delete secret ${name} of ${project} (${versions} version${versions === 1 ? '' : 's'})?` +
								(referenced ? ' The app references it and restarts without it.' : '') +
								' This cannot be undone.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'delete_secret', target),
				});
			}
			return remove();
		},
	);
}
