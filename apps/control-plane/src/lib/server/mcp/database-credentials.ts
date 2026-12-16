import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { databaseRotateSchema, databaseCredentialCreateSchema, type DatabaseCredentialView } from '@yoal/contracts';
import { core } from '../core';
import {
	requires,
	text,
	run,
	declined,
	mintConfirmation,
	verifyConfirmation,
	type McpToolContext,
} from './registry';

/** Database credentials: metadata and rotation only, never a secret. */
export function registerDatabaseCredentialTools({ tool, principal, era }: McpToolContext): void {
	tool(
		'rotate_database_credentials',
		{
			title: 'Rotate database credentials',
			description:
				'Rotate the owner or monitor password. The node runs ALTER ROLE and verifies the new value before the ' +
				'control plane swaps the live secret; attached apps restart with it. No password is returned.',
			inputSchema: databaseRotateSchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:credentials', 'database:update'),
		},
		async ({ database, ...input }) =>
			run(() => {
				const rotation = core.databases.rotateCredentials(principal, database, input);
				return {
					rotation,
					nextSteps: ['The node applies ALTER ROLE on its next pull; poll get_database or the rotation list.'],
				};
			}),
	);

	// Named credentials (docs/DATABASES.md §16). Metadata only: a password is never returned over
	// MCP; apps get theirs injected and humans reveal it from the dashboard or `yoal db credentials`.
	const credentialNote =
		'No password is returned over MCP: apps attached with the credential get it injected, and humans reveal it from the dashboard or `yoal db credentials reveal`.';
	const credentialInput = z.object({
		database: z.string().describe('Database name'),
		credentialId: z.string().describe('Credential id (dbc_…) from list_database_credentials'),
	});

	tool(
		'list_database_credentials',
		{
			title: 'List database credentials',
			description:
				'List a database\'s credentials: the built-in owner and monitor roles plus named app, readonly and backup roles, with status, purpose and expiry. ' +
				credentialNote,
			inputSchema: z.object({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('database:read'),
		},
		async ({ database }) => run(() => ({ credentials: core.databases.listCredentials(principal, database) })),
	);

	tool(
		'create_database_credential',
		{
			title: 'Create database credential',
			description:
				'Create a named Postgres credential: app (read/write on tables), readonly (SELECT only) or backup (read for dumps). ' +
				'The node provisions the role; it starts pending and is ready once the node confirms. ' +
				'Use it from an app with attach_database and `credential`. ' +
				credentialNote,
			inputSchema: databaseCredentialCreateSchema.extend({ database: z.string().describe('Database name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:credentials', 'database:update'),
		},
		async ({ database, ...input }) =>
			run(() => ({
				credential: core.databases.createCredential(principal, database, input),
				nextSteps: ['The node creates the role on its next pull; poll list_database_credentials until it is ready.'],
			})),
	);

	tool(
		'rotate_database_credential',
		{
			title: 'Rotate database credential',
			description:
				'Rotate a named (app, readonly or backup) credential\'s password. The node runs ALTER ROLE first; only then does the live ' +
				'secret swap and apps attached with this credential restart with it. For the owner or monitor use rotate_database_credentials. ' +
				credentialNote,
			inputSchema: credentialInput,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
			scopeChallenge: requires('database:credentials', 'database:update'),
		},
		async ({ database, credentialId }) =>
			run(() => ({
				credential: core.databases.rotateNamedCredential(principal, database, credentialId),
				nextSteps: ['The node applies ALTER ROLE on its next pull; poll list_database_credentials until it is ready.'],
			})),
	);

	tool(
		'revoke_database_credential',
		{
			title: 'Revoke database credential',
			description:
				'Revoke a named (app, readonly or backup) credential: the node disables its login, so anything still using it is locked out. ' +
				'Refused while an app is attached with it (detach_database first). Requires confirmation.',
			inputSchema: credentialInput,
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('database:credentials', 'database:update'),
		},
		async ({ database, credentialId }, ctx) => {
			const revoke = () =>
				run(() => ({
					credential: core.databases.revokeCredential(principal, database, credentialId),
					nextSteps: ['The node disables the role on its next pull; it then shows as revoked.'],
				}));
			// The dashboard assistant gates destructive tools in the chat UI before they reach here.
			if (era === 'assistant') return revoke();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Revoking credential ${credentialId} needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to revoke it from the Yoal dashboard: ${core.ctx.config.platformOrigin}/databases/${encodeURIComponent(database)}`,
					),
				};
			const target = `${database}/${credentialId}`;
			const key = `confirm_revoke_database_credential:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			// Only an answer to a prompt we issued (signed requestState bound to this target) counts.
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'revoke_database_credential', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: credential ${credentialId} was not revoked (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm === true) return revoke();
			// Fail before prompting when the revoke can't be found.
			let credential: DatabaseCredentialView | undefined;
			try {
				credential = core.databases.listCredentials(principal, database).find((item) => item.id === credentialId);
			} catch (error) {
				return run(() => {
					throw error;
				});
			}
			if (!credential) return { isError: true, ...text(`Credential ${credentialId} was not found on "${database}".`) };
			return inputRequired({
				inputRequests: {
					[key]: inputRequired.elicit({
						message:
							`Revoke the ${credential.role} credential "${credential.username}" on "${database}"? ` +
							'Anything still connecting with it is locked out.',
						requestedSchema: schema,
					}),
				},
				requestState: mintConfirmation(principal, 'revoke_database_credential', target),
			});
		},
	);
}
