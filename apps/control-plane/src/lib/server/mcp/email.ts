import { createHash } from 'node:crypto';
import { acceptedContent, inputRequired } from '@modelcontextprotocol/server';
import * as z from 'zod';
import {
	EMAIL_MAX_RECIPIENTS,
	EMAIL_SANDBOX_ADDRESS_LIMITS,
	emailEventKinds,
	emailSandboxAddressCreateSchema,
	type EmailSandboxAddressView,
	emailSendSchema,
	type EmailDomainView,
} from '@yoal/contracts';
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

/** Email (docs/EMAIL.md §9). */
export function registerEmailTools({ tool, principal, era }: McpToolContext): void {
	// --- email (docs/EMAIL.md §9; no credential, settings or org-state tools: D58, platform admin only) ----
	const emailNote =
		'Mail goes out from an address on one of the org\'s verified sending domains. A new org starts in the sandbox ' +
		'(low limits, its own verified domains and verified sandbox recipients only) until an org owner or admin requests ' +
		'production access and a platform admin approves it. Recipients on the suppression list ' +
		'(hard bounces, complaints, manual entries) are dropped from a message, not reported as an error.';

	/** What the user still has to add to DNS, phrased so an agent can relay it as-is. */
	const emailDomainNextSteps = (view: EmailDomainView): string[] => {
		const missing = view.records.filter((record) => !record.ok);
		if (view.status === 'verified' && missing.length === 0) return [`${view.name} is verified and every record checks out.`];
		const steps = missing.map(
			(record) =>
				`${record.required ? 'Required' : 'Recommended'} (${record.purpose}): ${record.type} record at ${record.name}` +
				`${record.priority !== undefined ? ` with priority ${record.priority}` : ''}, value: ${record.value}` +
				(record.note ? ` (${record.note})` : ''),
		);
		if (view.status !== 'verified')
			steps.push(`After adding the records, call check_email_domain with domain "${view.name}". Sending works once the DKIM record is found.`);
		else if (view.failingSince)
			steps.push(`The DKIM record went missing at ${view.failingSince}; sending from ${view.name} pauses if it is not back within 72 hours.`);
		return steps;
	};

	const recipientInputSchema = z.union([
		z.string().describe('Bare address, e.g. ada@example.com'),
		z.object({ name: z.string().max(200).optional(), address: z.string().describe('Bare address') }),
	]);
	const recipientsInputSchema = z.array(recipientInputSchema).max(EMAIL_MAX_RECIPIENTS).default([]);
	const recipientLabel = (recipient: z.infer<typeof recipientInputSchema>) =>
		typeof recipient === 'string' ? recipient : recipient.name ? `${recipient.name} <${recipient.address}>` : recipient.address;
	const recipientAddressOf = (recipient: z.infer<typeof recipientInputSchema>) =>
		(typeof recipient === 'string' ? recipient : recipient.address).trim();

	/** Why a send would be refused before the policy check even runs, so the user isn't asked to confirm a dead end. */
	const emailSendBlocker = (from: z.infer<typeof recipientInputSchema>): string | null => {
		const settings = core.email.settings();
		if (!settings.nodeId)
			return 'Email is not set up on this platform yet: a platform admin has to choose a mail node in the Yoal dashboard (Email → Mail server) before anything can be delivered.';
		const address = recipientAddressOf(from);
		const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
		let domains: EmailDomainView[];
		try {
			domains = core.email.listDomains(principal);
		} catch {
			// A token with email:send but not email:read: leave the domain checks to core.email.send.
			return null;
		}
		const match = domains.find((entry) => entry.name === domain);
		const usable = domains.filter((entry) => entry.status === 'verified' && entry.sending).map((entry) => entry.name);
		const elsewhere = usable.length ? ` Verified sending domains: ${usable.join(', ')}.` : ' The org has no verified sending domain yet.';
		if (!match) return `${domain} is not a sending domain of this org. Add it with create_email_domain.${elsewhere}`;
		if (match.status !== 'verified')
			return `${domain} is not verified yet (status ${match.status}). Use get_email_domain to see the DNS records it still needs.${elsewhere}`;
		if (!match.sending) return `Sending from ${domain} is turned off for this org.${elsewhere}`;
		return null;
	};

	tool(
		'get_email_status',
		{
			title: 'Get email status',
			description:
				'Whether Email is set up on this platform (a mail node is chosen), the org\'s sending state (sandbox, active or paused, with the reason), ' +
				'limits, messages sent today, bounce and complaint rates, and its sending domains. Start here before sending. ' +
				emailNote,
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async () =>
			run(() => {
				const org = core.email.orgView(principal);
				const settings = core.email.settings();
				const domains = core.email.listDomains(principal).map((view) => ({ name: view.name, status: view.status, sending: view.sending, receiving: view.receiving }));
				const nextSteps: string[] = [];
				if (!settings.nodeId)
					nextSteps.push('Email is not set up yet: a platform admin chooses a mail node in the Yoal dashboard (Email → Mail server). Until then nothing is delivered.');
				if (settings.paused) nextSteps.push('A platform admin has paused all outgoing mail on this platform.');
				if (org.state === 'paused') nextSteps.push(`This org's sending is paused: ${org.pausedReason ?? 'by a platform admin'}. Only a platform admin can resume it.`);
				if (org.state === 'sandbox') {
					nextSteps.push(
						`The org is in the sandbox (${org.perSecond}/s, ${org.perDay}/day): mail goes only to its verified domains and to verified sandbox recipients (list_email_addresses, add_email_address).`,
					);
					let request: ReturnType<typeof core.email.accessRequest> = null;
					try {
						request = core.email.accessRequest(principal);
					} catch {
						// Unknown request state: the generic step below still applies.
					}
					if (request?.status === 'pending')
						nextSteps.push(`Production access was requested at ${request.createdAt} and is waiting for a platform admin; the requester gets an email with the answer.`);
					else
						nextSteps.push(
							(request?.status === 'denied' ? `The last production access request was denied${request.note ? ` (${request.note})` : ''}. ` : '') +
								'For real traffic, an org owner or admin requests production access: Email → Sandbox in the Yoal dashboard, ' +
								`\`yoal email request-access --use-case "…" --volume <per day>\`, or POST ${core.ctx.config.platformOrigin}/api/v1/email/access-request. A platform admin reviews it.`,
						);
				}
				if (!domains.some((entry) => entry.status === 'verified' && entry.sending))
					nextSteps.push('No verified sending domain yet: add one with create_email_domain.');
				return {
					setUp: settings.nodeId !== null,
					platformPaused: settings.paused,
					org,
					domains,
					smtp: { host: settings.hostnames.submission, port: 587, secure: 'starttls' },
					nextSteps,
				};
			}),
	);

	tool(
		'list_email_domains',
		{
			title: 'List email domains',
			description: 'List the org\'s sending domains with their verification status and DNS records (each with its last check result).',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async () => run(() => ({ domains: core.email.listDomains(principal) })),
	);

	tool(
		'get_email_domain',
		{
			title: 'Get email domain',
			description:
				'Get one sending domain: status, every DNS record it needs (DKIM, SPF, DMARC) with what public DNS returned at the last check, ' +
				'and `nextSteps` listing exactly which records the user still has to add. Relay those to the user verbatim.',
			inputSchema: z.object({ domain: z.string().describe('Domain name, e.g. example.com') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async ({ domain }) =>
			run(() => {
				const view = core.email.getDomain(principal, domain);
				return { domain: view, nextSteps: emailDomainNextSteps(view) };
			}),
	);

	tool(
		'create_email_domain',
		{
			title: 'Create email domain',
			description:
				'Add a sending domain to the org. Yoal generates its DKIM key and, when the domain is in the platform\'s Cloudflare zone and ' +
				'`autoDns` is on, creates the records itself; otherwise the result lists the records the user must add at their DNS host. ' +
				'Sending works once the DKIM record is found (check_email_domain).',
			inputSchema: z.object({
				domain: z.string().describe('Domain to send from, e.g. example.com or mail.example.com'),
				sending: z.boolean().default(true).describe('Allow sending from it right away once verified'),
				autoDns: z.boolean().default(true).describe('Create the records through Cloudflare when Yoal manages the zone'),
			}),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('email:update'),
			feature: 'EMAIL',
		},
		async ({ domain, sending, autoDns }) =>
			run(async () => {
				const view = await core.email.createDomain(principal, { name: domain, sending, autoDns });
				return { domain: view, nextSteps: emailDomainNextSteps(view) };
			}),
	);

	tool(
		'check_email_domain',
		{
			title: 'Check email domain',
			description:
				'Look the domain\'s records up in public DNS now and update its status (verified once DKIM is found). DNS changes can take a few ' +
				'minutes to show up; if a record is still missing, wait and check again rather than asking the user to re-add it.',
			inputSchema: z.object({ domain: z.string().describe('Domain name') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async ({ domain }) =>
			run(async () => {
				const view = await core.email.checkDomain(principal, domain);
				return { domain: view, nextSteps: emailDomainNextSteps(view) };
			}),
	);

	const sendEmailInputSchema = z.object({
		from: recipientInputSchema.describe('Sender: an address on a verified sending domain of the org'),
		to: recipientsInputSchema,
		cc: recipientsInputSchema,
		bcc: recipientsInputSchema,
		replyTo: z.array(recipientInputSchema).max(10).default([]),
		subject: z.string().max(998).describe('One line'),
		inReplyTo: z.string().max(998).regex(/^<[^<>\s]+>$/).optional().describe('`messageId` of the received email this answers (get_received_email), so mail apps keep the thread together'),
		text: z.string().optional().describe('Plain-text body; give text, html or both'),
		html: z.string().optional().describe('HTML body'),
		tags: z.record(z.string(), z.string()).default({}).describe('Up to 10 key/value tags, echoed in the message log'),
		idempotencyKey: z.string().min(1).max(255).optional().describe('Repeat sends with the same key within 24 h return the first message'),
	});

	tool(
		'send_email',
		{
			title: 'Send email',
			description:
				`Send a real email to real people from the org's verified domain (at most ${EMAIL_MAX_RECIPIENTS} recipients across to, cc and bcc). ` +
				'The user must confirm each message before it is sent, and a sent message cannot be recalled: only send what the user asked for. ' +
				'The result is the message id; delivery happens afterwards, so follow it with get_email_message. ' +
				'In the sandbox, only verified recipients are accepted. Attachments and raw MIME are API/SMTP only. ' +
				emailNote,
			inputSchema: sendEmailInputSchema,
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('email:send'),
			feature: 'EMAIL',
		},
		async ({ inReplyTo, ...fields }, ctx) => {
			const input = { ...fields, ...(inReplyTo ? { headers: { 'In-Reply-To': inReplyTo, References: inReplyTo } } : {}) };
			const send = (idempotencyKey?: string) =>
				run(async () => {
					const result = await core.email.send(principal, { ...input, ...(idempotencyKey && !input.idempotencyKey ? { idempotencyKey } : {}) });
					return {
						...result,
						nextSteps: [
							`Accepted for delivery, not yet delivered. Call get_email_message with id "${result.id}" to see each recipient's status.`,
							...(result.suppressed.length
								? [`Dropped because they are on the suppression list: ${result.suppressed.join(', ')}. See list_email_suppressions.`]
								: []),
						],
					};
				});
			// The dashboard assistant asks for a click in the chat before this runs (CONFIRM_TOOLS).
			if (era === 'assistant') return send();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						'Sending email needs your confirmation, which this MCP client can\'t show. ' +
							`Ask the user to send it themselves (POST ${core.ctx.config.platformOrigin}/api/v1/email/send with an API key, or their SMTP client).`,
					),
				};
			// The prompt is bound to this exact message: a confirmed state can't be reused for different content.
			const target = createHash('sha256').update(JSON.stringify(input)).digest('base64url');
			const key = 'confirm_send_email';
			const schema = z.object({ confirm: z.boolean() });
			const state = ctx.mcpReq.requestState();
			const prompted = verifyConfirmation(state, principal, 'send_email', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: the email "${input.subject}" was not sent (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				// Fail before prompting when the message can't be sent anyway.
				const parsed = emailSendSchema.safeParse(input);
				if (!parsed.success)
					return { isError: true, ...text(parsed.error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('\n')) };
				const blocker = emailSendBlocker(input.from);
				if (blocker) return { isError: true, ...text(blocker) };
				const body = (input.text ?? (input.html ?? '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
				const lines = [
					'Send this email? It goes to real recipients and cannot be recalled.',
					'',
					`From: ${recipientLabel(input.from)}`,
					...(input.to.length ? [`To: ${input.to.map(recipientLabel).join(', ')}`] : []),
					...(input.cc.length ? [`Cc: ${input.cc.map(recipientLabel).join(', ')}`] : []),
					...(input.bcc.length ? [`Bcc: ${input.bcc.map(recipientLabel).join(', ')}`] : []),
					...(input.replyTo.length ? [`Replies go to: ${input.replyTo.map(recipientLabel).join(', ')}`] : []),
					`Subject: ${input.subject}`,
					'',
					body.length > 500 ? `${body.slice(0, 500)}…` : body,
				];
				return inputRequired({
					inputRequests: { [key]: inputRequired.elicit({ message: lines.join('\n'), requestedSchema: schema }) },
					requestState: mintConfirmation(principal, 'send_email', target),
				});
			}
			// One confirmation sends once: replaying the same confirmed state hits the same idempotency key.
			return send(`mcp-${createHash('sha256').update(String(state)).digest('base64url')}`);
		},
	);

	tool(
		'list_email_messages',
		{
			title: 'List email messages',
			description:
				'The org\'s message log, newest first: sender, subject, overall status and each recipient\'s latest status. ' +
				'Filter by `recipient` (exact address) or `status`; page with `before` (the oldest createdAt you have).',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(200).default(20),
				before: z.string().optional().describe('ISO timestamp: only messages created before it'),
				recipient: z.string().optional().describe('Exact recipient address'),
				status: z.enum(emailEventKinds).optional(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async ({ limit, before, recipient, status }) =>
			run(() => ({
				messages: core.email.listMessages(principal, {
					limit,
					...(before ? { before } : {}),
					...(recipient ? { recipient } : {}),
					...(status ? { status } : {}),
				}),
			})),
	);

	tool(
		'get_email_message',
		{
			title: 'Get email message',
			description:
				'One message by id (em_…): each recipient\'s status (accepted, deferred, delivered, bounced, complained, rejected, suppressed) ' +
				'and the last SMTP response from the receiving server, which explains bounces and deferrals.',
			inputSchema: z.object({ id: z.string().describe('Message id, em_…') }),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async ({ id }) => run(() => ({ message: core.email.getMessage(principal, id) })),
	);

	tool(
		'list_email_suppressions',
		{
			title: 'List email suppressions',
			description:
				'Addresses the org never sends to: hard bounces, complaints, unsubscribes and manual entries, newest first. ' +
				'Pass `address` to check one address.',
			inputSchema: z.object({
				limit: z.number().int().min(1).max(1000).default(100),
				address: z.string().optional().describe('Exact address to look up'),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async ({ limit, address }) =>
			run(() => ({ suppressions: core.email.listSuppressions(principal, { limit, ...(address ? { address } : {}) }) })),
	);

	tool(
		'remove_email_suppression',
		{
			title: 'Remove email suppression',
			description:
				'Take an address off the suppression list so mail to it is attempted again. Only do this when the user says the address ' +
				'is fixed (e.g. the mailbox exists again): sending to addresses that bounce or complain can pause the whole org. Requires confirmation.',
			inputSchema: z.object({ address: z.string().describe('Suppressed address') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('email:read', 'email:update'),
			feature: 'EMAIL',
		},
		async ({ address }, ctx) => {
			const remove = () =>
				run(() => {
					core.email.removeSuppression(principal, address);
					return { ok: true, address };
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Removing ${address} from the suppression list needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to remove it themselves (DELETE ${core.ctx.config.platformOrigin}/api/v1/email/suppressions/${encodeURIComponent(address)}).`,
					),
				};
			const target = address.trim().toLowerCase();
			const key = `confirm_remove_email_suppression:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'remove_email_suppression', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: ${address} stays on the suppression list (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let entry;
				try {
					entry = core.email.listSuppressions(principal, { address, limit: 1 })[0];
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (!entry) return { isError: true, ...text(`${address} is not on the suppression list.`) };
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Remove ${entry.address} from the suppression list? It was added on ${entry.createdAt} (${entry.reason}). ` +
								'Mail to it will be attempted again; repeated bounces or complaints can pause sending for the whole org.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'remove_email_suppression', target),
				});
			}
			return remove();
		},
	);

	// Sandbox recipients (docs/EMAIL.md §4.3): single addresses an org in the sandbox may send to once
	// their owner clicked a link. Adding one mails a third party, so it is confirmed like a send.
	const sandboxAddressNextSteps = (view: EmailSandboxAddressView): string[] =>
		view.status === 'verified'
			? [`${view.address} is verified: the sandbox accepts mail to it.`]
			: [
					`A verification link went to ${view.address}${view.expiresAt ? ` (it expires at ${view.expiresAt})` : ''}. ` +
						'Mail to it is refused until its owner opens the link and confirms; ask the user to check that inbox, then call list_email_addresses.',
				];
	const sandboxAddressOf = (address: string): EmailSandboxAddressView | undefined => {
		const wanted = address.trim().toLowerCase();
		return core.email.listSandboxAddresses(principal).find((entry) => entry.address === wanted);
	};

	tool(
		'list_email_addresses',
		{
			title: 'List email sandbox recipients',
			description:
				'Single addresses the org may send to while it is in the email sandbox, besides its own verified domains: ' +
				'each is pending until its owner confirms the emailed link, then verified. Not needed once the org is active.',
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
			scopeChallenge: requires('email:read'),
			feature: 'EMAIL',
		},
		async () =>
			run(() => {
				const org = core.email.orgView(principal);
				return {
					state: org.state,
					addresses: core.email.listSandboxAddresses(principal),
					limits: EMAIL_SANDBOX_ADDRESS_LIMITS,
					...(org.state === 'sandbox' ? {} : { note: 'The org is out of the sandbox: it can send to any address; this list is not used.' }),
				};
			}),
	);

	tool(
		'add_email_address',
		{
			title: 'Add email sandbox recipient',
			description:
				'Add a sandbox recipient: Yoal emails the address a single-use link (valid 24 hours), and mail to it is accepted once its owner confirms. ' +
				'Calling it again for a pending address sends a fresh link (at most once a minute). Only add an address the user named, ' +
				'ideally a mailbox they can read: the link goes to a real person. Requires confirmation.',
			inputSchema: z.object({ address: z.string().describe('Bare address, e.g. ada@gmail.com') }),
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
			scopeChallenge: requires('email:read', 'email:update'),
			feature: 'EMAIL',
		},
		async ({ address }, ctx) => {
			const add = () =>
				run(async () => {
					const view = await core.email.addSandboxAddress(principal, { address });
					return { address: view, nextSteps: sandboxAddressNextSteps(view) };
				});
			// The dashboard assistant asks for a click in the chat before this runs (CONFIRM_TOOLS).
			if (era === 'assistant') return add();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Emailing a verification link to ${address} needs your confirmation, which this MCP client can't show. ` +
							'Ask the user to add it themselves in the Yoal dashboard (Email → Sandbox) or with `yoal email addresses add`.',
					),
				};
			const target = address.trim().toLowerCase();
			const key = `confirm_add_email_address:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'add_email_address', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: no verification link went to ${address} (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				const parsed = emailSandboxAddressCreateSchema.safeParse({ address });
				if (!parsed.success) return { isError: true, ...text(`${address} is not a valid email address.`) };
				let existing: EmailSandboxAddressView | undefined;
				try {
					existing = sandboxAddressOf(address);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				// Already verified: nothing is mailed, so there is nothing to confirm.
				if (existing?.status === 'verified') return add();
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Email a verification link to ${target}? ` +
								(existing ? 'It replaces the link sent earlier. ' : '') +
								'Once its owner confirms, this organisation can send test mail to it while in the sandbox.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'add_email_address', target),
				});
			}
			return add();
		},
	);

	tool(
		'remove_email_address',
		{
			title: 'Remove email sandbox recipient',
			description:
				'Remove a sandbox recipient. While the org is in the sandbox, sends to it are refused again, and adding it back needs a new ' +
				'confirmation from its owner. Requires confirmation.',
			inputSchema: z.object({ address: z.string().describe('The sandbox recipient to remove') }),
			annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
			scopeChallenge: requires('email:read', 'email:update'),
			feature: 'EMAIL',
		},
		async ({ address }, ctx) => {
			const remove = () =>
				run(() => {
					core.email.removeSandboxAddress(principal, address);
					return { ok: true, address: address.trim().toLowerCase() };
				});
			if (era === 'assistant') return remove();
			if (era === 'legacy')
				return {
					isError: true,
					...text(
						`Removing ${address} from the sandbox recipients needs your confirmation, which this MCP client can't show. ` +
							`Ask the user to remove it themselves (DELETE ${core.ctx.config.platformOrigin}/api/v1/email/addresses/${encodeURIComponent(address)}).`,
					),
				};
			const target = address.trim().toLowerCase();
			const key = `confirm_remove_email_address:${target}`;
			const schema = z.object({ confirm: z.boolean() });
			const prompted = verifyConfirmation(ctx.mcpReq.requestState(), principal, 'remove_email_address', target);
			const answer = prompted ? acceptedContent(ctx.mcpReq.inputResponses, key, schema) : undefined;
			const responded = prompted && ctx.mcpReq.inputResponses?.[key] !== undefined;
			if (responded && answer?.confirm !== true) {
				const cancelled = text(`Cancelled: ${address} stays a sandbox recipient (the user did not confirm).`);
				declined.add(cancelled);
				return cancelled;
			}
			if (answer?.confirm !== true) {
				let entry: EmailSandboxAddressView | undefined;
				try {
					entry = sandboxAddressOf(address);
				} catch (error) {
					return run(() => {
						throw error;
					});
				}
				if (!entry) return { isError: true, ...text(`${address} is not a sandbox recipient of this org.`) };
				return inputRequired({
					inputRequests: {
						[key]: inputRequired.elicit({
							message:
								`Remove ${entry.address} from the sandbox recipients (${entry.status})? ` +
								'While the organisation is in the sandbox, mail to it is refused again until its owner confirms a new link.',
							requestedSchema: schema,
						}),
					},
					requestState: mintConfirmation(principal, 'remove_email_address', target),
				});
			}
			return remove();
		},
	);
}
