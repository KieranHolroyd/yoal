import { isIP } from 'node:net';
import { nodes } from '@yoal/db';
import type { Principal } from '@yoal/contracts';
import type { CoreContext } from '../context.ts';
import { ForbiddenError, ValidationError } from '../errors.ts';
import { VIP_SETTINGS_KEY, readVipSettings, setVipSettings } from './vip/core.ts';
import { vipConfigFromEnv } from './vip/driver.ts';
import { WEBHOOK_SETTINGS_KEY, readWebhookSettings, setWebhookSettings } from './webhook/core.ts';
import { webhookConfigFromEnv, webhookSecretFromEnv } from './webhook/index.ts';

/**
 * Settings → High availability → Steering (HA-PLAN H18, W8): the `vip`, `webhook` and
 * `dns-failover` drivers' operator settings, kept in the `settings` table so they replicate to every
 * control plane with the database and need no restart. The VRRP password and the webhook secret are
 * sealed with the platform key; a view only says whether one is set. The `YOAL_VIP_*`,
 * `YOAL_STEERING_WEBHOOK_*` and `YOAL_DNS_FAILOVER_*` variables are the fallback while nothing is
 * saved here (older installs).
 */

export const DNS_FAILOVER_SETTINGS_KEY = 'ha:steering_dns_failover';
const PLATFORM_KEY_ORG = 'platform';

export type SettingSource = 'dashboard' | 'environment' | 'default';

export interface SteeringSettingsView {
	vip: {
		source: SettingSource;
		address: string | null;
		interface: string;
		routerId: number;
		advertInterval: number;
		preferredNodeId: string | null;
		passwordSet: boolean;
	};
	webhook: {
		source: SettingSource;
		url: string | null;
		allowHosts: string[];
		allowPrivateNetwork: boolean;
		secretSet: boolean;
	};
	dnsFailover: { source: SettingSource; proxied: boolean; ttlSeconds: number };
}

export interface DnsFailoverSettings {
	proxied: boolean;
	ttlSeconds: number;
}

/** The DNS failover record settings in force: the dashboard's, else the environment's, else 60 s proxied. */
export function dnsFailoverSettings(ctx: Pick<CoreContext, 'sqlite'>, env: Record<string, string | undefined> = process.env): DnsFailoverSettings & { source: SettingSource } {
	const row = ctx.sqlite.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?').get(DNS_FAILOVER_SETTINGS_KEY);
	if (row) {
		try {
			const parsed = JSON.parse(row.value) as Partial<DnsFailoverSettings>;
			if (typeof parsed.proxied === 'boolean' && typeof parsed.ttlSeconds === 'number')
				return { source: 'dashboard', proxied: parsed.proxied, ttlSeconds: clampTtl(parsed.ttlSeconds) };
		} catch {
			// fall through to the environment
		}
	}
	if (env.YOAL_DNS_FAILOVER_PROXIED !== undefined || env.YOAL_DNS_FAILOVER_TTL !== undefined) {
		const parsed = Number(env.YOAL_DNS_FAILOVER_TTL ?? 60);
		return {
			source: 'environment',
			proxied: !['false', '0'].includes((env.YOAL_DNS_FAILOVER_PROXIED ?? 'true').toLowerCase()),
			ttlSeconds: Number.isInteger(parsed) ? clampTtl(parsed) : 60,
		};
	}
	return { source: 'default', proxied: true, ttlSeconds: 60 };
}

function clampTtl(value: number): number {
	return Math.min(3_600, Math.max(60, Math.round(value)));
}

export class SteeringOperatorSettings {
	constructor(private readonly ctx: CoreContext) {}

	view(principal: Principal): SteeringSettingsView {
		this.assert(principal, 'platform:read');
		const vip = readVipSettings(this.ctx);
		const envVip = vipConfigFromEnv();
		const webhook = readWebhookSettings(this.ctx);
		const envWebhook = webhookConfigFromEnv();
		const dns = dnsFailoverSettings(this.ctx);
		return {
			vip: vip
				? {
						source: 'dashboard',
						address: vip.address,
						interface: vip.interface,
						routerId: vip.routerId,
						advertInterval: vip.advertInterval ?? 1,
						preferredNodeId: vip.preferredNodeId ?? null,
						passwordSet: true,
					}
				: {
						source: envVip ? 'environment' : 'default',
						address: envVip?.address ?? null,
						interface: envVip?.interface ?? 'eth0',
						routerId: envVip?.routerId ?? 51,
						advertInterval: envVip?.advertInterval ?? 1,
						preferredNodeId: process.env.YOAL_VIP_PREFERRED_NODE?.trim() || null,
						passwordSet: Boolean(process.env.YOAL_VIP_AUTH_PASS?.trim()),
					},
			webhook: webhook
				? {
						source: 'dashboard',
						url: webhook.url,
						allowHosts: webhook.allowHosts ?? [],
						allowPrivateNetwork: webhook.allowPrivateNetwork === true,
						secretSet: true,
					}
				: {
						source: envWebhook ? 'environment' : 'default',
						url: envWebhook?.url ?? null,
						allowHosts: envWebhook?.allowHosts ?? [],
						allowPrivateNetwork: envWebhook?.allowPrivateNetwork === true,
						secretSet: Boolean(envWebhook && webhookSecretFromEnv()),
					},
			dnsFailover: { source: dns.source, proxied: dns.proxied, ttlSeconds: dns.ttlSeconds },
		};
	}

	saveVip(
		principal: Principal,
		input: { address: string; interface: string; routerId: number; advertInterval: number; authPass?: string; preferredNodeId: string | null },
	): void {
		this.assert(principal, 'platform:ha');
		const address = input.address.trim();
		const [ip, prefix] = address.split('/');
		if (!ip || !isIP(ip) || (prefix !== undefined && !/^\d{1,3}$/.test(prefix)))
			throw new ValidationError('The floating address must be an IP address, optionally with a prefix (192.0.2.100/24).');
		if (!/^[A-Za-z0-9_.:-]{1,15}$/.test(input.interface)) throw new ValidationError('The interface must be a network interface name such as eth0.');
		if (!Number.isInteger(input.routerId) || input.routerId < 1 || input.routerId > 255)
			throw new ValidationError('The VRRP router id must be 1–255, the same on every node and unique on the network.');
		if (!Number.isInteger(input.advertInterval) || input.advertInterval < 1 || input.advertInterval > 255)
			throw new ValidationError('The advert interval must be 1–255 seconds.');
		if (input.preferredNodeId && !this.ctx.db.select({ id: nodes.id }).from(nodes).all().some((node) => node.id === input.preferredNodeId))
			throw new ValidationError('The preferred node is not a node of this install.');
		const existing = readVipSettings(this.ctx);
		const password =
			input.authPass?.trim() ||
			(existing ? this.ctx.secrets.open(PLATFORM_KEY_ORG, existing.authPassSealed) : process.env.YOAL_VIP_AUTH_PASS?.trim());
		if (!password) throw new ValidationError('Set the VRRP password (1–8 characters).');
		if (!/^[\x21-\x7e]{1,8}$/.test(password)) throw new ValidationError('The VRRP password must be 1–8 printable characters with no spaces (VRRP sends only 8).');
		setVipSettings(this.ctx, {
			address,
			interface: input.interface,
			routerId: input.routerId,
			advertInterval: input.advertInterval,
			authPass: password,
			preferredNodeId: input.preferredNodeId,
			...(existing?.sockets ? { sockets: existing.sockets } : {}),
		});
		this.ctx.audit.record({
			principal,
			action: 'ha.steering.vip.save',
			resource: 'steering',
			args: { address, interface: input.interface, routerId: input.routerId, preferredNodeId: input.preferredNodeId, password: input.authPass ? 'replaced' : 'kept' },
			result: 'ok',
		});
	}

	saveWebhook(principal: Principal, input: { url: string; secret?: string; allowHosts: string[]; allowPrivateNetwork: boolean }): void {
		this.assert(principal, 'platform:ha');
		let url: URL;
		try {
			url = new URL(input.url.trim());
		} catch {
			throw new ValidationError('The webhook URL is not a URL.');
		}
		if (url.username || url.password) throw new ValidationError('The webhook URL must not carry credentials; the HMAC secret signs each request.');
		if (url.protocol !== 'https:' && !(url.protocol === 'http:' && input.allowPrivateNetwork))
			throw new ValidationError('The webhook URL must be https:// (http:// only to a private network you allow).');
		const hosts = input.allowHosts.map((host) => host.trim().toLowerCase()).filter(Boolean);
		const bad = hosts.find((host) => !/^[a-z0-9.*-]{1,253}$/.test(host));
		if (bad) throw new ValidationError(`"${bad}" is not a hostname.`);
		const existing = readWebhookSettings(this.ctx);
		const secret = input.secret?.trim() || (existing ? this.ctx.secrets.open(PLATFORM_KEY_ORG, existing.secretSealed) : webhookSecretFromEnv());
		if (!secret) throw new ValidationError('Set the HMAC secret the receiver verifies (at least 16 characters).');
		if (!/^[\x21-\x7e]{16,256}$/.test(secret)) throw new ValidationError('The HMAC secret must be 16–256 printable characters with no spaces.');
		setWebhookSettings(this.ctx, { url: url.toString(), secret, allowHosts: hosts, allowPrivateNetwork: input.allowPrivateNetwork });
		this.ctx.audit.record({
			principal,
			action: 'ha.steering.webhook.save',
			resource: 'steering',
			args: { url: url.origin, allowHosts: hosts, allowPrivateNetwork: input.allowPrivateNetwork, secret: input.secret ? 'replaced' : 'kept' },
			result: 'ok',
		});
	}

	saveDnsFailover(principal: Principal, input: DnsFailoverSettings): void {
		this.assert(principal, 'platform:ha');
		if (!Number.isInteger(input.ttlSeconds) || input.ttlSeconds < 60 || input.ttlSeconds > 3_600)
			throw new ValidationError('The record TTL must be 60–3600 seconds.');
		this.ctx.sqlite.run(
			'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
			[DNS_FAILOVER_SETTINGS_KEY, JSON.stringify({ proxied: input.proxied, ttlSeconds: input.ttlSeconds }), this.ctx.now()],
		);
		this.ctx.audit.record({ principal, action: 'ha.steering.dns-failover.save', resource: 'steering', args: { ...input }, result: 'ok' });
	}

	/** Forget the dashboard's settings for one driver (the environment's apply again, if any). */
	clear(principal: Principal, driver: 'vip' | 'webhook' | 'dns-failover'): void {
		this.assert(principal, 'platform:ha');
		const key = driver === 'vip' ? VIP_SETTINGS_KEY : driver === 'webhook' ? WEBHOOK_SETTINGS_KEY : DNS_FAILOVER_SETTINGS_KEY;
		this.ctx.sqlite.run('DELETE FROM settings WHERE key = ?', [key]);
		this.ctx.audit.record({ principal, action: `ha.steering.${driver}.clear`, resource: 'steering', args: {}, result: 'ok' });
	}

	private assert(principal: Principal, capability: 'platform:read' | 'platform:ha'): void {
		if (capability === 'platform:read' && (this.ctx.platformIam.allows(principal, 'platform:read') || this.ctx.platformIam.allows(principal, 'platform:ha'))) return;
		if (capability === 'platform:ha' && this.ctx.platformIam.allows(principal, 'platform:ha')) return;
		throw new ForbiddenError('Steering settings are for platform operators and admins.');
	}
}
