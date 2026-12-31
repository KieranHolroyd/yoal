import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, like, lt, or, sql } from 'drizzle-orm';
import { simpleParser, type AddressObject, type Attachment, type ParsedMail } from 'mailparser';
import { emailAddresses, emailDomains, emailInbound, emailRoutes } from '@yoal/db';
import {
	EMAIL_CATCH_ALL,
	EMAIL_INBOUND_LIMITS,
	EMAIL_ROUTE_ID_PREFIX,
	emailInboundUpdateSchema,
	emailRouteCreateSchema,
	emailRouteLocalPartSchema,
	emailRouteUpdateSchema,
	normalizeAddress,
	type EmailAuthResult,
	type EmailForwardTargetStatus,
	type EmailInboundDetailView,
	type EmailInboundView,
	type EmailInboxView,
	type EmailRouteView,
	type MailInboundDeliver,
	type MailStateRoute,
	type Principal,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import type { EmailDomainRow } from './email.ts';
import { ConflictError, CoreError, NotFoundError, QuotaError, ValidationError } from './errors.ts';
import { newId, parseJson } from './util.ts';

/**
 * Receiving email (docs/EMAIL.md §6.3, D538): the addresses an org set up on its domains, and the
 * inbox of what arrived at them. `yoal-mail` accepts, checks and forwards; this decides what
 * exists, stores what is kept (sealed with the org key, in the platform object store) and shows it.
 */

type RouteRow = typeof emailRoutes.$inferSelect;
type InboundRow = typeof emailInbound.$inferSelect;

/** What the inbox needs from `EmailService`. */
export interface EmailInboundHost {
	requireFeature(): void;
	requireMailNode(nodeId: string): void;
	bumpMail(): void;
	domainRow(principal: Principal, name: string): EmailDomainRow;
	isSuppressed(orgId: string, address: string): boolean;
	/** Mail a forward target its confirmation link; a confirmed address is returned as it is. */
	addSandboxAddress(principal: Principal, raw: { address: string }): Promise<unknown>;
}

const DAY_MS = 86_400_000;
const RETENTION_MS = EMAIL_INBOUND_LIMITS.retentionDays * DAY_MS;
const OBJECT_PREFIX = 'email-inbound';
const DELETE_BATCH = 200;
/** An HTML part larger than this is left out of the view; the original can still be downloaded. */
const MAX_VIEW_HTML = 5 * 1024 * 1024;
/** Where a page of the inbox starts or ends: a time and the message at it. */
function parseCursor(value: string, option: 'before' | 'after'): { at: number; id: string } {
	const cursor = /^(\d{1,16})\.(ei_[a-z0-9]{8,64})$/.exec(value);
	if (!cursor) throw new ValidationError(`\`${option}\` must be the \`${option === 'before' ? 'nextBefore' : 'nextAfter'}\` of an earlier page.`);
	return { at: Number(cursor[1]), id: cursor[2]! };
}
/** Sorts before every real message id, for a cursor that names a moment instead of a message. */
const NO_MESSAGE = 'ei_00000000';
const iso = (value: number | null) => (value === null ? null : new Date(value).toISOString());

function addresses(value: AddressObject | AddressObject[] | undefined): string[] {
	const list = value === undefined ? [] : Array.isArray(value) ? value : [value];
	return list
		.flatMap((entry) => entry.value)
		.flatMap((entry) => entry.group ?? [entry])
		.map((entry) => (entry.name && entry.address ? `${entry.name} <${entry.address}>` : (entry.address ?? entry.name)))
		.filter((entry) => entry.length > 0);
}

export class EmailInboundService {
	constructor(
		private readonly ctx: CoreContext,
		private readonly host: EmailInboundHost,
	) {}

	// ------------------------------------------------------------------ addresses

	private routeView(row: RouteRow, domain: { name: string; receiving: boolean; verifiedAt: number | null }): EmailRouteView {
		const targets = parseJson<string[]>(row.forwardJson, []);
		const verified = this.verifiedAmong(row.orgId, targets);
		const status = (address: string): EmailForwardTargetStatus =>
			!verified.has(address) ? 'pending' : this.host.isSuppressed(row.orgId, address) ? 'suppressed' : 'verified';
		return {
			id: row.id,
			address: `${row.localPart}@${domain.name}`,
			domain: domain.name,
			catchAll: row.localPart === EMAIL_CATCH_ALL,
			enabled: row.enabled,
			keep: row.keep,
			forwardTo: targets.map((address) => ({ address, status: status(address) })),
			description: row.description,
			receiving: domain.receiving && domain.verifiedAt !== null,
			lastReceivedAt: iso(row.lastReceivedAt),
			createdAt: iso(row.createdAt)!,
			updatedAt: iso(row.updatedAt)!,
		};
	}

	private verifiedAmong(orgId: string, targets: string[]): Set<string> {
		if (targets.length === 0) return new Set();
		return new Set(
			this.ctx.db
				.select({ address: emailAddresses.address })
				.from(emailAddresses)
				.where(and(eq(emailAddresses.orgId, orgId), inArray(emailAddresses.address, targets), isNotNull(emailAddresses.verifiedAt)))
				.all()
				.map((row) => row.address),
		);
	}

	listRoutes(principal: Principal, options: { domain?: string } = {}): EmailRouteView[] {
		const domain = options.domain ? this.host.domainRow(principal, options.domain) : null;
		this.ctx.iam.require(principal, 'email:read', domain ? { type: 'emailDomain', id: domain.id } : { type: 'org' });
		return this.ctx.db
			.select({ route: emailRoutes, name: emailDomains.name, receiving: emailDomains.receiving, verifiedAt: emailDomains.verifiedAt })
			.from(emailRoutes)
			.innerJoin(emailDomains, eq(emailDomains.id, emailRoutes.domainId))
			.where(and(eq(emailRoutes.orgId, principal.orgId), ...(domain ? [eq(emailRoutes.domainId, domain.id)] : [])))
			.all()
			// By domain, with the catch-all last: it only gets what the others don't.
			.sort(
				(a, b) =>
					a.name.localeCompare(b.name) ||
					Number(a.route.localPart === EMAIL_CATCH_ALL) - Number(b.route.localPart === EMAIL_CATCH_ALL) ||
					a.route.localPart.localeCompare(b.route.localPart),
			)
			.map((row) => this.routeView(row.route, row));
	}

	private routeRow(principal: Principal, id: string): { route: RouteRow; domain: EmailDomainRow } {
		const row = this.ctx.db
			.select({ route: emailRoutes, domain: emailDomains })
			.from(emailRoutes)
			.innerJoin(emailDomains, eq(emailDomains.id, emailRoutes.domainId))
			.where(and(eq(emailRoutes.id, id), eq(emailRoutes.orgId, principal.orgId)))
			.get();
		if (!row) throw new NotFoundError(`Address ${id}`);
		return row;
	}

	getRoute(principal: Principal, id: string): EmailRouteView {
		const { route, domain } = this.routeRow(principal, id);
		this.ctx.iam.require(principal, 'email:read', { type: 'emailDomain', id: domain.id });
		return this.routeView(route, domain);
	}

	/**
	 * Check the actions of an address. Sending somebody's mail elsewhere is a way to read it, so
	 * adding a target needs `email:inbox` as well as `email:update`.
	 */
	private checkActions(principal: Principal, domain: EmailDomainRow, address: string, next: { keep: boolean; forwardTo: string[] }, current: string[]): void {
		if (!next.keep && next.forwardTo.length === 0)
			throw new ValidationError('Choose what happens to the mail: keep it in the inbox, forward it, or both.');
		if (next.forwardTo.some((target) => !current.includes(target))) this.ctx.iam.require(principal, 'email:inbox', { type: 'emailDomain', id: domain.id });
		if (next.forwardTo.includes(address)) throw new ValidationError(`${address} can't forward to itself.`);
	}

	/**
	 * Mail a confirmation link to each target nobody confirmed yet. The address is saved first and
	 * forwards to a target once it is confirmed, so a link that could not go out is only reported.
	 */
	private async inviteTargets(principal: Principal, targets: string[]): Promise<string | null> {
		const verified = this.verifiedAmong(principal.orgId, targets);
		const problems: string[] = [];
		for (const address of targets) {
			if (verified.has(address)) continue;
			try {
				await this.host.addSandboxAddress(principal, { address });
			} catch (error) {
				// A link that went out a moment ago is not a problem: it still works.
				if (error instanceof CoreError && error.code === 'rate_limited') continue;
				problems.push(`${address}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
		return problems.length ? `No confirmation link was sent to ${problems.join(' ')}` : null;
	}

	async createRoute(principal: Principal, raw: unknown): Promise<{ route: EmailRouteView; warning: string | null }> {
		this.host.requireFeature();
		const input = emailRouteCreateSchema.parse(raw);
		const at = input.address.lastIndexOf('@');
		if (at <= 0) throw new ValidationError('Give a full address, such as sales@example.com or *@example.com.');
		const local = emailRouteLocalPartSchema.safeParse(input.address.slice(0, at));
		if (!local.success) throw new ValidationError(local.error.issues[0]!.message);
		const domain = this.host.domainRow(principal, input.address.slice(at + 1));
		this.ctx.iam.require(principal, 'email:update', { type: 'emailDomain', id: domain.id });
		const address = `${local.data}@${domain.name}`;
		this.checkActions(principal, domain, address, input, []);
		const existing = this.ctx.db
			.select({ localPart: emailRoutes.localPart })
			.from(emailRoutes)
			.where(eq(emailRoutes.domainId, domain.id))
			.all();
		if (existing.some((row) => row.localPart === local.data)) throw new ConflictError(`${address} is already set up.`);
		if (existing.length >= EMAIL_INBOUND_LIMITS.routesPerDomain)
			throw new QuotaError(`A domain can hold at most ${EMAIL_INBOUND_LIMITS.routesPerDomain} addresses. A catch-all (*@${domain.name}) covers the rest.`);
		const now = this.ctx.now();
		const row: RouteRow = {
			id: newId(EMAIL_ROUTE_ID_PREFIX),
			orgId: principal.orgId,
			domainId: domain.id,
			localPart: local.data,
			keep: input.keep,
			forwardJson: JSON.stringify(input.forwardTo),
			enabled: input.enabled,
			description: input.description,
			lastReceivedAt: null,
			createdBy: principal.userId,
			createdAt: now,
			updatedAt: now,
		};
		this.ctx.db.insert(emailRoutes).values(row).run();
		this.host.bumpMail();
		this.audit(principal, 'email.route.create', row.id, { address, keep: input.keep, forwardTo: input.forwardTo });
		const warning = await this.inviteTargets(principal, input.forwardTo);
		return { route: this.routeView(row, domain), warning };
	}

	async updateRoute(principal: Principal, id: string, raw: unknown): Promise<{ route: EmailRouteView; warning: string | null }> {
		const { route, domain } = this.routeRow(principal, id);
		this.ctx.iam.require(principal, 'email:update', { type: 'emailDomain', id: domain.id });
		const input = emailRouteUpdateSchema.parse(raw);
		const current = parseJson<string[]>(route.forwardJson, []);
		const next = { keep: input.keep ?? route.keep, forwardTo: input.forwardTo ?? current };
		const address = `${route.localPart}@${domain.name}`;
		this.checkActions(principal, domain, address, next, current);
		this.ctx.db
			.update(emailRoutes)
			.set({
				keep: next.keep,
				forwardJson: JSON.stringify(next.forwardTo),
				enabled: input.enabled ?? route.enabled,
				description: input.description ?? route.description,
				updatedAt: this.ctx.now(),
			})
			.where(eq(emailRoutes.id, route.id))
			.run();
		this.host.bumpMail();
		this.audit(principal, 'email.route.update', route.id, { address, ...input });
		const added = next.forwardTo.filter((target) => !current.includes(target));
		return { warning: added.length ? await this.inviteTargets(principal, added) : null, route: this.getRoute(principal, id) };
	}

	/** Stop an address. Mail it already received stays in the inbox until it expires. */
	deleteRoute(principal: Principal, id: string): void {
		const { route, domain } = this.routeRow(principal, id);
		this.ctx.iam.require(principal, 'email:update', { type: 'emailDomain', id: domain.id });
		this.ctx.db.delete(emailRoutes).where(eq(emailRoutes.id, route.id)).run();
		this.host.bumpMail();
		this.audit(principal, 'email.route.delete', route.id, { address: `${route.localPart}@${domain.name}` });
	}

	/** The org's addresses that forward to `target`. */
	routesForwardingTo(orgId: string, target: string): string[] {
		const address = normalizeAddress(target);
		return this.ctx.db
			.select({ localPart: emailRoutes.localPart, forwardJson: emailRoutes.forwardJson, domain: emailDomains.name })
			.from(emailRoutes)
			.innerJoin(emailDomains, eq(emailDomains.id, emailRoutes.domainId))
			.where(eq(emailRoutes.orgId, orgId))
			.all()
			.filter((row) => parseJson<string[]>(row.forwardJson, []).includes(address))
			.map((row) => `${row.localPart}@${row.domain}`);
	}

	/** Addresses as the mail node needs them: only confirmed forward targets leave here. */
	routesForState(domains: Array<{ id: string; name: string }>): MailStateRoute[] {
		if (domains.length === 0) return [];
		const names = new Map(domains.map((domain) => [domain.id, domain.name]));
		const verified = new Set(
			this.ctx.db
				.select({ orgId: emailAddresses.orgId, address: emailAddresses.address })
				.from(emailAddresses)
				.where(isNotNull(emailAddresses.verifiedAt))
				.all()
				.map((row) => `${row.orgId}\0${row.address}`),
		);
		return this.ctx.db
			.select()
			.from(emailRoutes)
			.all()
			.flatMap((row) => {
				const domain = names.get(row.domainId);
				if (!domain) return [];
				return [
					{
						id: row.id,
						orgId: row.orgId,
						domain,
						localPart: row.localPart,
						enabled: row.enabled,
						keep: row.keep,
						forwardTo: parseJson<string[]>(row.forwardJson, []).filter((target) => verified.has(`${row.orgId}\0${target}`)),
					},
				];
			});
	}

	// ------------------------------------------------------------------ the inbox

	private usedBytes(orgId: string): number {
		return (
			this.ctx.sqlite
				.query<{ n: number }, [string]>('SELECT COALESCE(SUM(size_bytes), 0) AS n FROM email_inbound WHERE org_id = ? AND object_key IS NOT NULL')
				.get(orgId)?.n ?? 0
		);
	}

	inboxFull(orgId: string): boolean {
		return this.usedBytes(orgId) >= EMAIL_INBOUND_LIMITS.inboxBytes;
	}

	/** Tell the mail node when an org's inbox became full, or has room again. */
	private trackFull(orgId: string, wasFull: boolean): void {
		const full = this.inboxFull(orgId);
		if (full === wasFull) return;
		this.host.bumpMail();
		if (!full) return;
		this.ctx.inbox?.notifications.publish({
			topic: 'system',
			severity: 'warning',
			title: 'The email inbox is full',
			body: 'Addresses that keep mail are putting new messages off until there is room. Senders retry for a few days. Delete messages you no longer need.',
			audience: { type: 'org', orgId, permission: 'email:inbox' },
			orgId,
			href: '/email/inbox',
			groupKey: `email-inbox-full:${orgId}`,
		});
	}

	/** One received message from the mail node. Idempotent on its id, so the agent may send it again. */
	async receive(nodeId: string, input: MailInboundDeliver): Promise<{ stored: boolean }> {
		this.host.requireMailNode(nodeId);
		const { message, raw } = input;
		const has = () => this.ctx.db.select({ id: emailInbound.id }).from(emailInbound).where(eq(emailInbound.id, message.id)).get() !== undefined;
		if (has()) return { stored: true };
		if (message.keep && !raw) throw new ValidationError('A message that is kept needs its body.');
		const domain = () =>
			this.ctx.db
				.select({ id: emailDomains.id })
				.from(emailDomains)
				.where(and(eq(emailDomains.orgId, message.orgId), eq(emailDomains.name, message.domain.toLowerCase())))
				.get();
		// The domain was removed while the message was on its way: there is no inbox to put it in.
		if (!domain()) return { stored: false };
		const wasFull = this.inboxFull(message.orgId);
		const now = this.ctx.now();
		let objectKey: string | null = null;
		if (message.keep && raw) {
			objectKey = `${OBJECT_PREFIX}/${message.orgId}/${message.id}.eml`;
			await this.ctx.objectStore.put(objectKey, this.ctx.secrets.sealBytes(message.orgId, Buffer.from(raw, 'base64')), 'application/octet-stream');
		}
		const owner = domain();
		if (!owner) {
			if (objectKey) await this.ctx.objectStore.delete(objectKey).catch(() => undefined);
			return { stored: false };
		}
		this.ctx.db
			.insert(emailInbound)
			.values({
				id: message.id,
				orgId: message.orgId,
				domainId: owner.id,
				routeId: message.routeId,
				recipient: normalizeAddress(message.recipient),
				envelopeFrom: message.envelopeFrom,
				fromAddress: message.from,
				fromName: message.fromName,
				subject: message.subject,
				snippet: message.keep ? message.snippet : '',
				sizeBytes: message.sizeBytes,
				attachments: message.attachments,
				spf: message.spf,
				dkim: message.dkim,
				dmarc: message.dmarc,
				spam: message.spam,
				spamScore: message.spamScore,
				spamReasonsJson: JSON.stringify(message.spamReasons),
				forwardedJson: JSON.stringify(message.forwardedTo),
				objectKey,
				readAt: null,
				receivedAt: Date.parse(message.receivedAt) || now,
				// Taken now, not before the body was stored: `after` relies on rows appearing in this order.
				createdAt: this.ctx.now(),
			})
			.onConflictDoNothing()
			.run();
		this.ctx.db.update(emailRoutes).set({ lastReceivedAt: now }).where(eq(emailRoutes.id, message.routeId)).run();
		this.trackFull(message.orgId, wasFull);
		return { stored: true };
	}

	/** Every org's received mail of the last day, counted: how the platform admin sees the spam filter work. */
	filterDay(): { received: number; checked: number; marked: number } {
		return this.ctx.sqlite
			.query<{ received: number; checked: number; marked: number }, [number]>(
				'SELECT COUNT(*) AS received, COUNT(spam_score) AS checked, COALESCE(SUM(spam), 0) AS marked FROM email_inbound WHERE created_at >= ?',
			)
			.get(this.ctx.now() - DAY_MS)!;
	}

	private view(row: InboundRow): EmailInboundView {
		return {
			id: row.id,
			recipient: row.recipient,
			from: row.fromAddress,
			fromName: row.fromName,
			subject: row.subject,
			snippet: row.snippet,
			sizeBytes: row.sizeBytes,
			attachments: row.attachments,
			spf: row.spf as EmailAuthResult,
			dkim: row.dkim as EmailAuthResult,
			dmarc: row.dmarc as EmailAuthResult,
			spam: row.spam,
			spamScore: row.spamScore,
			spamReasons: parseJson<string[]>(row.spamReasonsJson, []),
			read: row.readAt !== null,
			stored: row.objectKey !== null,
			forwardedTo: parseJson<string[]>(row.forwardedJson, []),
			receivedAt: iso(row.receivedAt)!,
			expiresAt: iso(row.createdAt + RETENTION_MS)!,
		};
	}

	/**
	 * The org's received mail, newest first. Everything here needs `email:inbox`, the list too: a
	 * subject line is often the sign-in code itself. A person allowed on one domain passes `domain`.
	 *
	 * `after` turns it round for automations: what was stored since that cursor, oldest first. It
	 * goes by when Yoal stored a message, not by when it arrived, so mail the node handed over late
	 * is not skipped, and it does not depend on who has read what.
	 */
	list(
		principal: Principal,
		options: { domain?: string; recipient?: string; search?: string; unread?: boolean; limit?: number; before?: string; after?: string } = {},
	): EmailInboxView {
		if (options.before && options.after) throw new ValidationError('Use `before` or `after`, not both.');
		const domain = options.domain ? this.host.domainRow(principal, options.domain) : null;
		this.ctx.iam.require(principal, 'email:inbox', domain ? { type: 'emailDomain', id: domain.id } : { type: 'org' });
		const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50) || 50, 1), 200);
		const scope = [eq(emailInbound.orgId, principal.orgId), ...(domain ? [eq(emailInbound.domainId, domain.id)] : [])];
		const filters = [...scope];
		if (options.recipient) filters.push(eq(emailInbound.recipient, normalizeAddress(options.recipient)));
		if (options.unread) filters.push(isNull(emailInbound.readAt));
		const search = options.search?.trim().slice(0, 200);
		if (search) {
			const pattern = `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
			const matches = (column: Parameters<typeof like>[0]) => sql`${column} LIKE ${pattern} ESCAPE '\\'`;
			filters.push(or(matches(emailInbound.subject), matches(emailInbound.fromAddress), matches(emailInbound.fromName), matches(emailInbound.recipient))!);
		}
		if (options.before) {
			const { at, id } = parseCursor(options.before, 'before');
			filters.push(or(lt(emailInbound.receivedAt, at), and(eq(emailInbound.receivedAt, at), lt(emailInbound.id, id)))!);
		}
		// This millisecond may still get another message, with an id that sorts before one already
		// handed out, so `after` only covers the ones that are over.
		const settled = lt(emailInbound.createdAt, this.ctx.now());
		if (options.after) {
			const { at, id } = parseCursor(options.after, 'after');
			filters.push(settled, or(gt(emailInbound.createdAt, at), and(eq(emailInbound.createdAt, at), gt(emailInbound.id, id)))!);
		}
		const rows = this.ctx.db
			.select()
			.from(emailInbound)
			.where(and(...filters))
			.orderBy(...(options.after ? [asc(emailInbound.createdAt), asc(emailInbound.id)] : [desc(emailInbound.receivedAt), desc(emailInbound.id)]))
			.limit(limit + 1)
			.all();
		const page = rows.slice(0, limit);
		const last = page.at(-1);
		const cursorOf = (row: { createdAt: number; id: string } | undefined) => (row ? `${row.createdAt}.${row.id}` : null);
		const newest = () =>
			this.ctx.db
				.select({ createdAt: emailInbound.createdAt, id: emailInbound.id })
				.from(emailInbound)
				.where(and(...scope, settled))
				.orderBy(desc(emailInbound.createdAt), desc(emailInbound.id))
				.limit(1)
				.get();
		const unread = this.ctx.db
			.select({ n: sql<number>`COUNT(*)` })
			.from(emailInbound)
			.where(and(...scope, isNull(emailInbound.readAt)))
			.get();
		return {
			messages: page.map((row) => this.view(row)),
			nextBefore: !options.after && rows.length > limit && last ? `${last.receivedAt}.${last.id}` : null,
			nextAfter: options.after ? (cursorOf(last) ?? options.after) : (cursorOf(newest()) ?? `${this.ctx.now() - 1}.${NO_MESSAGE}`),
			unread: unread?.n ?? 0,
			usedBytes: this.usedBytes(principal.orgId),
			limitBytes: EMAIL_INBOUND_LIMITS.inboxBytes,
			retentionDays: EMAIL_INBOUND_LIMITS.retentionDays,
		};
	}

	private messageRow(principal: Principal, id: string): InboundRow {
		const row = this.ctx.db
			.select()
			.from(emailInbound)
			.where(and(eq(emailInbound.id, id), eq(emailInbound.orgId, principal.orgId)))
			.get();
		if (!row) throw new NotFoundError(`Received message ${id}`);
		this.ctx.iam.require(principal, 'email:inbox', { type: 'emailDomain', id: row.domainId });
		return row;
	}

	private async bytes(row: InboundRow): Promise<Buffer> {
		if (!row.objectKey) throw new NotFoundError('The body of a message that was only forwarded is not kept, so it was');
		let sealed: Uint8Array;
		try {
			sealed = await this.ctx.objectStore.get(row.objectKey);
		} catch (error) {
			throw new CoreError('message_unavailable', `The message could not be read from storage: ${error instanceof Error ? error.message : String(error)}`, 502);
		}
		return Buffer.from(this.ctx.secrets.openBytes(row.orgId, sealed));
	}

	private parse(raw: Buffer): Promise<ParsedMail> {
		return simpleParser(raw, { skipTextToHtml: true, maxHtmlLengthToParse: 1024 * 1024 });
	}

	/**
	 * The message as text. The parser converts HTML only when it is the whole message, not beside an
	 * attachment, so that case goes through it once more. Pictures it inlined are left out.
	 */
	private async textOf(parsed: ParsedMail): Promise<string | null> {
		if (parsed.text?.trim() || !parsed.html) return parsed.text ?? null;
		const html = parsed.html.replace(/\ssrc\s*=\s*(["'])data:[^"']*\1/gi, '');
		const converted = await this.parse(Buffer.from(`Content-Type: text/html; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n\r\n${html}`));
		return converted.text?.trim() ? converted.text : null;
	}

	/** A message opened for reading. Its HTML is the sender's own: render it only in a sandboxed frame. */
	async get(principal: Principal, id: string): Promise<EmailInboundDetailView> {
		const row = this.messageRow(principal, id);
		const base = { ...this.view(row), envelopeFrom: row.envelopeFrom };
		if (!row.objectKey) return { ...base, messageId: null, to: [], cc: [], replyTo: [], date: null, text: null, html: null, attachmentList: [] };
		const parsed = await this.parse(await this.bytes(row));
		// The first opening is on record; reloading the page is not a new fact.
		if (row.readAt === null) this.audit(principal, 'email.inbox.read', row.id, { recipient: row.recipient });
		return {
			...base,
			messageId: parsed.messageId ?? null,
			to: addresses(parsed.to),
			cc: addresses(parsed.cc),
			replyTo: addresses(parsed.replyTo),
			date: parsed.date && !Number.isNaN(parsed.date.getTime()) ? parsed.date.toISOString() : null,
			text: await this.textOf(parsed),
			html: parsed.html && parsed.html.length <= MAX_VIEW_HTML ? parsed.html : null,
			attachmentList: parsed.attachments
				.map((attachment, index) => ({ attachment, index }))
				.filter(({ attachment }) => !attachment.related)
				.map(({ attachment, index }) => ({ index, filename: fileName(attachment, index), contentType: attachment.contentType, sizeBytes: attachment.size })),
		};
	}

	/** The message exactly as stored: what the sender sent, under the headers Yoal added. */
	async raw(principal: Principal, id: string): Promise<Buffer> {
		const row = this.messageRow(principal, id);
		const body = await this.bytes(row);
		this.audit(principal, 'email.inbox.read', row.id, { recipient: row.recipient, raw: true });
		return body;
	}

	async attachment(principal: Principal, id: string, index: number): Promise<{ filename: string; contentType: string; content: Buffer }> {
		const row = this.messageRow(principal, id);
		const attachment = (await this.parse(await this.bytes(row))).attachments[index];
		if (!attachment) throw new NotFoundError(`Attachment ${index}`);
		return { filename: fileName(attachment, index), contentType: attachment.contentType, content: attachment.content };
	}

	update(principal: Principal, id: string, raw: unknown): EmailInboundView {
		const row = this.messageRow(principal, id);
		const { read } = emailInboundUpdateSchema.parse(raw);
		const readAt = read ? (row.readAt ?? this.ctx.now()) : null;
		this.ctx.db.update(emailInbound).set({ readAt }).where(eq(emailInbound.id, row.id)).run();
		return this.view({ ...row, readAt });
	}

	async delete(principal: Principal, id: string): Promise<void> {
		const row = this.messageRow(principal, id);
		const wasFull = this.inboxFull(row.orgId);
		await this.remove([row]);
		this.trackFull(row.orgId, wasFull);
		this.audit(principal, 'email.inbox.delete', row.id, { recipient: row.recipient });
	}

	/** Objects first: a row whose object is gone can be deleted again, an object without a row is lost track of. */
	private async remove(rows: Array<Pick<InboundRow, 'id' | 'objectKey'>>): Promise<void> {
		for (let i = 0; i < rows.length; i += 16) {
			const chunk = rows.slice(i, i + 16);
			await Promise.all(chunk.map((row) => (row.objectKey ? this.ctx.objectStore.delete(row.objectKey) : undefined)));
			this.ctx.db.delete(emailInbound).where(inArray(emailInbound.id, chunk.map((row) => row.id))).run();
		}
	}

	/** Every message of a domain, for deleting the domain (and so for purging an org). */
	async purgeDomain(domainId: string): Promise<void> {
		this.ctx.db.delete(emailRoutes).where(eq(emailRoutes.domainId, domainId)).run();
		for (;;) {
			const rows = this.ctx.db
				.select({ id: emailInbound.id, objectKey: emailInbound.objectKey })
				.from(emailInbound)
				.where(eq(emailInbound.domainId, domainId))
				.limit(DELETE_BATCH)
				.all();
			if (rows.length === 0) return;
			await this.remove(rows);
		}
	}

	/** Delete what is past its 30 days. A failed object delete leaves its row for the next sweep. */
	async expire(): Promise<number> {
		let removed = 0;
		const wasFull = new Map<string, boolean>();
		try {
			for (;;) {
				const rows = this.ctx.db
					.select({ id: emailInbound.id, orgId: emailInbound.orgId, objectKey: emailInbound.objectKey })
					.from(emailInbound)
					.where(lt(emailInbound.createdAt, this.ctx.now() - RETENTION_MS))
					.limit(DELETE_BATCH)
					.all();
				if (rows.length === 0) break;
				for (const { orgId } of rows) if (!wasFull.has(orgId)) wasFull.set(orgId, this.inboxFull(orgId));
				await this.remove(rows);
				removed += rows.length;
			}
		} finally {
			for (const [orgId, full] of wasFull) this.trackFull(orgId, full);
		}
		return removed;
	}

	private audit(principal: Principal, action: string, resourceId: string, args: Record<string, unknown>): void {
		this.ctx.audit.record({ principal, action, resource: 'email', resourceId, args, result: 'ok' });
	}
}

function fileName(attachment: Attachment, index: number): string {
	// eslint-disable-next-line no-control-regex
	const name = (attachment.filename ?? '').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 200);
	if (name) return name;
	return attachment.contentType === 'message/rfc822' ? `message-${index + 1}.eml` : `attachment-${index + 1}`;
}
