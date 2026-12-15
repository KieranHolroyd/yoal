import {
	ORG_CHANNEL_PREFIX,
	orgChannelCreateSchema,
	orgChannelUpdateSchema,
	type OrgChannelConfig,
	type OrgChannelCreateInput,
	type OrgChannelKind,
	type OrgChannelUpdateInput,
	type OrgChannelView,
	type OrgChannelsView,
	type Principal,
} from '@yoal/contracts';
import type { AlertMessage, Notifier } from './config.ts';
import type { CoreContext } from './context.ts';
import { defaultResolveHost, egressFetchFor, egressProblem, type EgressSeams } from './egress.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { isPrivateAddress, maskUrl } from './log-drains.ts';
import { notificationRecipients, WebhookNotifier } from './notify.ts';
import { DiscordNotifier, NtfyNotifier, SlackNotifier } from './notify-chat.ts';
import { newId, parseJson } from './util.ts';

/**
 * Per-org notification channels (docs/ALERTS.md §10, D422).
 *
 * Platform channels come from the host environment and are shared by every org. An org can add its
 * own Slack, Discord, webhook, email and ntfy channels here; each config is sealed with the org's
 * data key (`SecretService.seal`, D18), so a database dump does not expose webhook URLs or tokens,
 * and the API only ever returns a masked destination.
 *
 * Routing (AlertService): a rule that names channels gets those (platform names and `org:<id>`
 * refs); a rule that names none gets the org's enabled channels, or the platform's when the org has
 * none. Org webhooks go out through the egress check, so a channel cannot reach a private network.
 */

const MAX_CHANNELS_PER_ORG = 20;

interface ChannelRow {
	id: string;
	org_id: string;
	name: string;
	kind: string;
	config_sealed: string;
	target: string;
	enabled: number;
	last_used_at: number | null;
	last_result: string | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
}

export interface OrgNotifier {
	ref: string;
	name: string;
	notifier: Notifier;
}

/** A masked destination for display. */
export function channelTarget(config: OrgChannelConfig): string {
	if (config.kind === 'email') return config.to.map(maskEmail).join(', ');
	try {
		const url = new URL(config.url);
		const path = url.pathname.split('/').filter(Boolean);
		const last = path.at(-1) ?? '';
		// Slack and Discord URLs are credentials: show the host and the last four characters.
		if (config.kind === 'slack' || config.kind === 'discord') return `${url.host}/…${last.slice(-4)}`;
		return maskUrl(config.url);
	} catch {
		return config.kind;
	}
}

function maskEmail(address: string): string {
	const [local = '', domain = ''] = address.split('@');
	return `${local.slice(0, 1)}…@${domain}`;
}

/** Keep stored secrets a partial edit did not resend (`secret`, `token`; the URL itself for chat). */
function mergeConfig(previous: OrgChannelConfig, next: OrgChannelConfig): OrgChannelConfig {
	if (previous.kind !== next.kind) return next;
	if (next.kind === 'webhook' && previous.kind === 'webhook' && next.secret === undefined && previous.secret) return { ...next, secret: previous.secret };
	if (next.kind === 'ntfy' && previous.kind === 'ntfy' && next.token === undefined && previous.token) return { ...next, token: previous.token };
	return next;
}

export class OrgChannelService {
	/** Test seams for the egress check (the HTTP client and resolver). */
	seams: EgressSeams = {};

	constructor(private readonly ctx: CoreContext) {}

	canEdit(principal: Principal): boolean {
		return this.ctx.iam.can(principal, 'alert:update', { type: 'org' });
	}

	#requireRead(principal: Principal): void {
		this.ctx.iam.require(principal, 'metrics:read', { type: 'org' });
	}

	#requireEdit(principal: Principal): void {
		this.#requireRead(principal);
		if (!this.canEdit(principal)) throw new CoreError('forbidden', 'Only org owners and admins can change notification channels.', 403);
	}

	#rows(orgId: string): ChannelRow[] {
		return this.ctx.sqlite.query<ChannelRow, [string]>('SELECT * FROM alert_channels WHERE org_id = ? ORDER BY name COLLATE NOCASE').all(orgId);
	}

	#row(principal: Principal, id: string): ChannelRow {
		const bare = id.startsWith(ORG_CHANNEL_PREFIX) ? id.slice(ORG_CHANNEL_PREFIX.length) : id;
		const row = this.ctx.sqlite.query<ChannelRow, [string, string]>('SELECT * FROM alert_channels WHERE id = ? AND org_id = ?').get(bare, principal.orgId);
		if (!row) throw new NotFoundError('Notification channel');
		return row;
	}

	#view(row: ChannelRow): OrgChannelView {
		return {
			id: row.id,
			ref: `${ORG_CHANNEL_PREFIX}${row.id}`,
			name: row.name,
			kind: row.kind as OrgChannelKind,
			enabled: row.enabled === 1,
			target: row.target,
			createdAt: new Date(row.created_at).toISOString(),
			updatedAt: new Date(row.updated_at).toISOString(),
			lastUsedAt: row.last_used_at === null ? null : new Date(row.last_used_at).toISOString(),
			lastResult: row.last_result,
		};
	}

	#config(row: ChannelRow): OrgChannelConfig | null {
		try {
			return parseJson<OrgChannelConfig | null>(this.ctx.secrets.open(row.org_id, row.config_sealed), null);
		} catch {
			return null;
		}
	}

	list(principal: Principal): OrgChannelsView {
		this.#requireRead(principal);
		return {
			channels: this.#rows(principal.orgId).map((row) => this.#view(row)),
			platformChannels: [...new Set(this.ctx.notifiers.map((notifier) => notifier.name))],
			canEdit: this.canEdit(principal),
		};
	}

	/** Refuse destinations that resolve to a private address, at save time (sends check again). */
	async #assertDestination(config: OrgChannelConfig): Promise<void> {
		if (config.kind === 'email') {
			if (notificationRecipients(config.to).length === 0) throw new ValidationError('Add at least one email address.');
			return;
		}
		const problem = egressProblem(config.url, ['https:']);
		if (problem) throw new ValidationError(problem, [{ path: ['config', 'url'], message: problem }]);
		const host = new URL(config.url).hostname.replace(/^\[|\]$/g, '');
		let addresses: string[] = [];
		try {
			addresses = await (this.seams.resolveHost ?? defaultResolveHost)(host);
		} catch {
			throw new ValidationError(`${host} does not resolve.`, [{ path: ['config', 'url'], message: `${host} does not resolve.` }]);
		}
		const blocked = addresses.find(isPrivateAddress);
		if (blocked) throw new ValidationError(`${host} resolves to a private address (${blocked}).`, [{ path: ['config', 'url'], message: 'Private address' }]);
	}

	async create(principal: Principal, input: OrgChannelCreateInput): Promise<OrgChannelView> {
		this.#requireEdit(principal);
		const parsed = orgChannelCreateSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError('Invalid notification channel.', parsed.error.issues);
		const { name, enabled, config } = parsed.data;
		if (this.#rows(principal.orgId).length >= MAX_CHANNELS_PER_ORG) throw new ConflictError(`An organisation can have at most ${MAX_CHANNELS_PER_ORG} notification channels.`);
		if (this.#rows(principal.orgId).some((row) => row.name.toLowerCase() === name.toLowerCase())) throw new ConflictError(`A channel named "${name}" already exists.`);
		await this.#assertDestination(config);
		const id = newId('nch_');
		const now = this.ctx.now();
		this.ctx.sqlite.run(
			`INSERT INTO alert_channels (id, org_id, name, kind, config_sealed, target, enabled, created_by, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[id, principal.orgId, name, config.kind, this.ctx.secrets.seal(principal.orgId, JSON.stringify(config)), channelTarget(config), enabled ? 1 : 0, principal.userId, now, now],
		);
		this.ctx.audit.record({ principal, action: 'alert_channel.create', resource: 'alert_channel', resourceId: id, args: { name, kind: config.kind }, result: 'ok' });
		return this.#view(this.#row(principal, id));
	}

	async update(principal: Principal, id: string, input: OrgChannelUpdateInput): Promise<OrgChannelView> {
		this.#requireEdit(principal);
		const row = this.#row(principal, id);
		const parsed = orgChannelUpdateSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError('Invalid notification channel.', parsed.error.issues);
		const patch = parsed.data;
		if (patch.name && this.#rows(principal.orgId).some((other) => other.id !== row.id && other.name.toLowerCase() === patch.name!.toLowerCase()))
			throw new ConflictError(`A channel named "${patch.name}" already exists.`);
		let sealed = row.config_sealed;
		let target = row.target;
		let kind = row.kind;
		if (patch.config) {
			const previous = this.#config(row);
			const config = previous ? mergeConfig(previous, patch.config) : patch.config;
			await this.#assertDestination(config);
			sealed = this.ctx.secrets.seal(row.org_id, JSON.stringify(config));
			target = channelTarget(config);
			kind = config.kind;
		}
		this.ctx.sqlite.run('UPDATE alert_channels SET name = ?, enabled = ?, kind = ?, config_sealed = ?, target = ?, updated_at = ? WHERE id = ? AND org_id = ?', [
			patch.name ?? row.name,
			patch.enabled === undefined ? row.enabled : patch.enabled ? 1 : 0,
			kind,
			sealed,
			target,
			this.ctx.now(),
			row.id,
			principal.orgId,
		]);
		this.ctx.audit.record({ principal, action: 'alert_channel.update', resource: 'alert_channel', resourceId: row.id, args: { name: patch.name ?? row.name, enabled: patch.enabled, config: patch.config ? patch.config.kind : undefined }, result: 'ok' });
		return this.#view(this.#row(principal, row.id));
	}

	delete(principal: Principal, id: string): void {
		this.#requireEdit(principal);
		const row = this.#row(principal, id);
		this.ctx.sqlite.run('DELETE FROM alert_channels WHERE id = ? AND org_id = ?', [row.id, principal.orgId]);
		this.ctx.audit.record({ principal, action: 'alert_channel.delete', resource: 'alert_channel', resourceId: row.id, args: { name: row.name }, result: 'ok' });
	}

	/** Build a notifier from a stored config. Its `name` is the channel's ref (`org:<id>`). */
	#notifier(row: ChannelRow): Notifier | null {
		const config = this.#config(row);
		if (!config) return null;
		const ref = `${ORG_CHANNEL_PREFIX}${row.id}`;
		const fetch = egressFetchFor(this.seams);
		switch (config.kind) {
			case 'slack':
				return new SlackNotifier(config.url, { name: ref, fetch });
			case 'discord':
				return new DiscordNotifier(config.url, { name: ref, fetch });
			case 'ntfy':
				return new NtfyNotifier(config.url, config.token, { name: ref, fetch });
			case 'webhook': {
				const inner = new WebhookNotifier(config.url, { ...(config.secret ? { secret: config.secret } : {}), fetch, now: this.ctx.now });
				return { name: ref, notify: (alert: AlertMessage) => inner.notify(alert) };
			}
			case 'email': {
				const transport = this.ctx.config.email;
				const to = notificationRecipients(config.to);
				return {
					name: ref,
					notify: async (alert: AlertMessage) => {
						if (!transport) throw new Error('email is not configured on this platform');
						await Promise.all(
							to.map((recipient) =>
								transport.send({
									to: recipient,
									subject: `[Yoal ${alert.status === 'resolved' ? 'resolved' : alert.severity}] ${alert.title}`,
									text: alert.detail,
									tags: { yoal: 'alert' },
								}),
							),
						);
					},
				};
			}
		}
	}

	/** The org's enabled channels as notifiers, in name order. */
	notifiers(orgId: string): OrgNotifier[] {
		const out: OrgNotifier[] = [];
		for (const row of this.#rows(orgId)) {
			if (row.enabled !== 1) continue;
			const notifier = this.#notifier(row);
			if (notifier) out.push({ ref: notifier.name, name: row.name, notifier });
		}
		return out;
	}

	/** Note the outcome of a send on each org channel used. */
	recordUse(orgId: string, results: Record<string, string>): void {
		const now = this.ctx.now();
		for (const [ref, result] of Object.entries(results)) {
			if (!ref.startsWith(ORG_CHANNEL_PREFIX)) continue;
			this.ctx.sqlite.run('UPDATE alert_channels SET last_used_at = ?, last_result = ? WHERE id = ? AND org_id = ?', [now, result.slice(0, 300), ref.slice(ORG_CHANNEL_PREFIX.length), orgId]);
		}
	}

	/** Send a test through one org channel. */
	async test(principal: Principal, id: string, url: string): Promise<Record<string, string>> {
		this.#requireEdit(principal);
		const row = this.#row(principal, id);
		const notifier = this.#notifier(row);
		if (!notifier) throw new ConflictError('This channel’s settings cannot be read; save it again.');
		let result = 'ok';
		try {
			await notifier.notify({
				key: `alert_test:${row.id}`,
				title: 'Test alert',
				detail: `A test from Yoal’s Alerts → Channels. If you can read this, the channel “${row.name}” works.\n\n${url}`,
				severity: 'info',
				url,
			});
		} catch (error) {
			result = ((error as Error)?.message ?? String(error)).slice(0, 300);
		}
		const results = { [`${ORG_CHANNEL_PREFIX}${row.id}`]: result };
		this.recordUse(principal.orgId, results);
		return results;
	}
}
