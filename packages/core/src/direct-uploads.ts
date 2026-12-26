import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { nodes, projects, settings, storageInstances } from '@yoal/db';
import {
	DIRECT_UPLOADS_CAPABILITY,
	DIRECT_UPLOAD_LABEL,
	directUploadHost,
	directUploadServices,
	directUploadsUpdateSchema,
	isCloudflareIpv4,
	isIpv4,
	isTemporaryContentDomain,
	type DirectUploadHostStatus,
	type DirectUploadService as DirectUploadServiceName,
	type DirectUploadsUpdate,
	type DirectUploadsView,
	type Principal,
} from '@yoal/contracts';
import { nodeHasCapability } from './capability-gate.ts';
import type { CoreContext } from './context.ts';
import { nodeDnsResolver, type DnsResolver } from './domains.ts';
import { ConflictError, CoreError, ValidationError } from './errors.ts';
import { publicHost } from './steering/dns-failover/core.ts';
import { CloudflareDnsProvider } from './steering/dns/cloudflare/provider.ts';
import { DnsProviderError, type DnsProvider, type DnsRecord, type DnsRecordInput } from './steering/dns/provider.ts';
import { parseJson } from './util.ts';

/**
 * Direct uploads (docs/EDGE.md "Direct uploads", D521).
 *
 * Cloudflare's proxy refuses a request body over 100 MB on Free and Pro, and nothing on the origin
 * can change that. The way past it is not to go through the proxy: each host that takes large
 * uploads gets its own DNS-only record beside the proxied wildcard. An exact name beats a wildcard
 * in DNS, so sites and the dashboard stay proxied.
 *
 * The records mirror the origin addresses of the content wildcard (the Cloudflare API returns them
 * even for a proxied record), so a DNS failover that rewrites the wildcard carries over. Only
 * records this service created or switched are ever changed; what it did is stored per host and
 * undone when the service is turned off.
 *
 * The control plane is on the platform host, which must stay proxied, so its signed object URLs
 * move to `uploads.<contentDomain>`: a route that serves those upload paths and nothing else.
 */

const SETTINGS_KEY = 'direct-uploads';
const STATE_KEY = 'direct-uploads.state';
/** `dns-failover` keeps its rotation here; a change means the wildcard has new addresses. */
const ROTATION_KEY = 'ha:ingress_rotation';
const RECORD_COMMENT = 'Managed by Yoal direct uploads';
/** Low, so a changed address reaches clients within a minute. */
const RECORD_TTL = 60;
/** With nothing changed, look for drift this often. */
const REFRESH_MS = 10 * 60_000;
/** After a change or a failure, look again this soon. */
const RETRY_MS = 60_000;
/** How long the upload host must have been direct before URLs use it: every ingress has pulled its route by then. */
const SETTLE_MS = 60_000;

type Services = Record<DirectUploadServiceName, boolean>;

interface HostState {
	service: DirectUploadServiceName;
	status: DirectUploadHostStatus;
	detail: string | null;
	/** When the status last changed. */
	since: number;
	/** Record ids Yoal created: deleted on release. */
	created: string[];
	/** Record ids that were there, proxied, and Yoal switched to DNS-only: switched back on release. */
	adopted: string[];
}

interface State {
	hosts: Record<string, HostState>;
	checkedAt: number | null;
}

export interface DirectUploadServiceOptions {
	/** Public DNS, for installs without a Cloudflare token. */
	dns?: Pick<DnsResolver, 'resolve4'>;
	/** Cloudflare transport for tests. */
	fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export class DirectUploadService {
	/** Zone name → its client. */
	readonly #zones = new Map<string, DnsProvider>();
	readonly #dns: Pick<DnsResolver, 'resolve4'>;
	readonly #fetch: DirectUploadServiceOptions['fetch'];
	#queue: Promise<void> = Promise.resolve();
	#ticking = false;
	#lastKey: string | null = null;
	#nextAt = 0;

	constructor(
		private readonly ctx: CoreContext,
		options: DirectUploadServiceOptions = {},
	) {
		this.#dns = options.dns ?? nodeDnsResolver;
		this.#fetch = options.fetch;
	}

	// ------------------------------------------------------------------------------ settings

	services(): Services {
		const stored = parseJson<Partial<Services>>(this.#setting(SETTINGS_KEY), {});
		return { registry: stored.registry === true, storage: stored.storage === true, uploads: stored.uploads === true };
	}

	view(principal: Principal): DirectUploadsView {
		if (!this.ctx.platformIam.canView(principal))
			throw new CoreError('forbidden', 'Platform admin permission required.', 403);
		const services = this.services();
		const state = this.#state();
		const wanted = this.#wanted(services);
		const names = new Map([...Object.entries(state.hosts).map(([host, entry]) => [host, entry.service] as const), ...wanted]);
		return {
			services,
			automatic: this.#automatic(),
			uploadHost: this.uploadHost(),
			uploadsActive: this.uploadOrigin() !== null,
			uploadsBlocked: services.uploads ? this.#uploadsBlocked(state) : null,
			hosts: [...names]
				.map(([host, service]) => {
					const entry = state.hosts[host];
					return {
						host,
						service,
						status: entry?.status ?? ('pending' as const),
						managed: Boolean(entry && entry.created.length + entry.adopted.length > 0),
						detail: entry?.detail ?? null,
					};
				})
				.sort((a, b) => a.host.localeCompare(b.host)),
			checkedAt: state.checkedAt === null ? null : new Date(state.checkedAt).toISOString(),
		};
	}

	/** Turn services on or off, then write the records before answering, so the caller sees the outcome. */
	async update(principal: Principal, raw: DirectUploadsUpdate): Promise<DirectUploadsView> {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError('forbidden', 'Only a platform admin role signed in to the dashboard can change direct uploads.', 403);
		const input = directUploadsUpdateSchema.parse(raw);
		const before = this.services();
		const next: Services = { ...before };
		for (const service of directUploadServices) if (input[service] !== undefined) next[service] = input[service];
		const turnedOn = directUploadServices.filter((service) => next[service] && !before[service]);
		if (turnedOn.length > 0) this.#assertOwnDomain();
		if (turnedOn.includes('uploads')) this.#assertUploadHostFree();
		this.#saveSetting(SETTINGS_KEY, next);
		// The upload route is part of the ingress nodes' desired state.
		this.ctx.projects.bump();
		this.ctx.audit.record({
			principal,
			action: 'direct_uploads.update',
			resource: 'platform',
			resourceId: 'direct-uploads',
			args: next,
			result: 'ok',
		});
		await this.reconcile();
		return this.view(principal);
	}

	/** Check and repair every record now. */
	async refresh(principal: Principal): Promise<DirectUploadsView> {
		if (!this.ctx.platformIam.canAdminister(principal))
			throw new CoreError('forbidden', 'Only a platform admin role signed in to the dashboard can change direct uploads.', 403);
		await this.reconcile();
		return this.view(principal);
	}

	#assertOwnDomain(): void {
		const domain = this.ctx.config.contentDomain;
		if (isIpv4(domain) || isTemporaryContentDomain(domain))
			throw new ValidationError('Direct uploads need your own content domain. A temporary address is never behind Cloudflare.');
	}

	/** The label is reserved now, but a project may have taken it before it was. */
	#assertUploadHostFree(): void {
		const holder = this.ctx.db.select({ slug: projects.slug }).from(projects).where(eq(projects.slug, DIRECT_UPLOAD_LABEL)).get();
		if (holder)
			throw new ConflictError(
				`A project already uses ${this.uploadHost()}. Rename it before turning on direct control-plane uploads.`,
			);
	}

	// ------------------------------------------------------------------------- upload host

	uploadHost(): string {
		return directUploadHost(this.ctx.config.contentDomain);
	}

	/** The host an ingress serves the signed upload paths on, or null while the service is off. */
	desiredUploadHost(): string | null {
		return this.services().uploads ? this.uploadHost() : null;
	}

	/**
	 * Where a signed PUT to the control plane should go, or null for the platform origin. The
	 * platform origin always works below the cap, so anything short of a confirmed direct path
	 * keeps using it.
	 */
	uploadOrigin(): string | null {
		if (!this.services().uploads || this.#uploadsBlocked(this.#state()) !== null) return null;
		return `${new URL(this.ctx.config.platformOrigin).protocol}//${this.uploadHost()}`;
	}

	#uploadsBlocked(state: State): string | null {
		const entry = state.hosts[this.uploadHost()];
		if (entry?.status !== 'direct') return `${this.uploadHost()} is not DNS-only yet.`;
		const ids = new Set(this.ctx.ingressSet.nodes());
		const ingress = this.ctx.db
			.select({ id: nodes.id, name: nodes.name, capabilitiesJson: nodes.capabilitiesJson })
			.from(nodes)
			.all()
			.filter((node) => ids.has(node.id));
		if (ingress.length === 0) return 'No ingress node is enrolled.';
		const old = ingress.filter((node) => !nodeHasCapability(node, DIRECT_UPLOADS_CAPABILITY));
		if (old.length > 0) return `Update the agent on ${old.map((node) => node.name).join(', ')}.`;
		if (this.ctx.now() - entry.since < SETTLE_MS) return 'The record is in place; waiting a minute for the ingress route.';
		return null;
	}

	// --------------------------------------------------------------------------- reconcile

	/**
	 * Called every few seconds. Reads settings only, until a host, the ingress rotation or the
	 * refresh interval says there is something to do.
	 */
	async tick(): Promise<void> {
		if (this.#ticking) return;
		const wanted = this.#wanted(this.services());
		if (wanted.size === 0 && Object.keys(this.#state().hosts).length === 0) return;
		const rotation = parseJson<{ records?: unknown }>(this.#setting(ROTATION_KEY), {}).records ?? null;
		const key = JSON.stringify([[...wanted], rotation]);
		const changed = key !== this.#lastKey;
		if (!changed && this.ctx.now() < this.#nextAt) return;
		this.#ticking = true;
		try {
			await this.reconcile();
			this.#lastKey = key;
			// The rotation is saved around the moment the wildcard is written, so look once more.
			if (changed) this.#nextAt = Math.min(this.#nextAt, this.ctx.now() + RETRY_MS);
		} finally {
			this.#ticking = false;
		}
	}

	/** Bring every record in line. Runs never overlap; a call made during one runs after it. */
	reconcile(): Promise<void> {
		const run = this.#queue.then(() => this.#reconcile());
		this.#queue = run.catch(() => undefined);
		return run;
	}

	async #reconcile(): Promise<void> {
		const wanted = this.#wanted(this.services());
		let failed = false;
		for (const [host, entry] of Object.entries(this.#state().hosts)) {
			if (wanted.has(host)) continue;
			try {
				await this.#release(host, entry);
				this.#saveHost(host, null);
			} catch (error) {
				failed = true;
				this.#saveHost(host, { ...entry, ...this.#status(entry, 'error', `Could not remove the DNS-only record: ${message(error)}`) });
			}
		}
		for (const [host, service] of wanted) {
			const entry: HostState = this.#state().hosts[host] ?? {
				service,
				status: 'pending',
				detail: null,
				since: this.ctx.now(),
				created: [],
				adopted: [],
			};
			entry.service = service;
			try {
				Object.assign(entry, this.#status(entry, ...(await this.#sync(host, entry))));
			} catch (error) {
				Object.assign(entry, this.#status(entry, 'error', message(error)));
			}
			if (entry.status !== 'direct') failed = true;
			this.#saveHost(host, entry);
		}
		const state = this.#state();
		state.checkedAt = this.ctx.now();
		this.#saveSetting(STATE_KEY, state);
		this.#nextAt = this.ctx.now() + (failed ? RETRY_MS : REFRESH_MS);
	}

	#status(entry: HostState, status: DirectUploadHostStatus, detail: string | null) {
		return { status, detail, since: entry.status === status ? entry.since : this.ctx.now() };
	}

	/** Every host the enabled services need, with the service it belongs to. */
	#wanted(services: Services): Map<string, DirectUploadServiceName> {
		const hosts = new Map<string, DirectUploadServiceName>();
		if (services.storage) {
			const inactive = this.ctx.orgs.inactiveOrgIds();
			const rows = this.ctx.db
				.select({ host: storageInstances.publicHost, orgId: storageInstances.orgId })
				.from(storageInstances)
				.where(and(eq(storageInstances.public, true), isNull(storageInstances.deletedAt), isNotNull(storageInstances.publicHost)))
				.all();
			for (const row of rows) if (row.host && !inactive.has(row.orgId)) hosts.set(row.host.toLowerCase(), 'storage');
		}
		// A host with a port is a development registry; no DNS record can express it.
		if (services.registry && this.ctx.registry.enabled() && !this.ctx.registry.host().includes(':'))
			hosts.set(this.ctx.registry.host().toLowerCase(), 'registry');
		if (services.uploads) hosts.set(this.uploadHost(), 'uploads');
		return new Map([...hosts].sort(([a], [b]) => a.localeCompare(b)));
	}

	/** Make `host` DNS-only at the origin. Fills in `entry.created`/`adopted` as records change. */
	async #sync(host: string, entry: HostState): Promise<[DirectUploadHostStatus, string | null]> {
		if (!this.#automatic()) return this.#lookup(host);
		const provider = await this.#provider(host);
		const existing = await provider.listRecords(host);
		const ids = new Set(existing.map((record) => record.id));
		entry.created = entry.created.filter((id) => ids.has(id));
		entry.adopted = entry.adopted.filter((id) => ids.has(id));
		const ours = new Set([...entry.created, ...entry.adopted]);
		const foreign = existing.filter((record) => !ours.has(record.id));

		if (foreign.length > 0 && ours.size === 0 && foreign.every((record) => !record.proxied))
			return ['direct', 'Your own DNS-only record; Yoal leaves it alone.'];
		const origin = await this.#origin();
		if (existing.length === 0 && origin.wildcard && !origin.proxied)
			return ['direct', 'The content domain is not proxied, so no separate record is needed.'];
		if (origin.addresses.length === 0)
			return ['error', `Yoal could not find this install's public address. Add an A record for *.${this.ctx.config.contentDomain}.`];

		for (const record of foreign.filter((candidate) => candidate.proxied)) {
			// A proxied record at our name that points at this install is safe to switch. Anything else
			// belongs to something Yoal does not know about.
			if (!origin.addresses.some((address) => sameAddress(address, record)))
				return ['conflict', `A proxied record points ${host} at ${record.content}, which is not this install. Remove it or make it DNS-only.`];
			await provider.updateRecord(record.id, this.#record(host, record));
			entry.adopted.push(record.id);
			ours.add(record.id);
		}

		// Now every record at the name is ours or a DNS-only one of theirs. Add before removing, so
		// the name never stops answering.
		const current = existing.filter((record) => ours.has(record.id));
		const stale = current.filter((record) => !origin.addresses.some((address) => sameAddress(address, record)));
		try {
			for (const address of origin.addresses) {
				const match = existing.find((record) => sameAddress(address, record));
				if (match) {
					if (match.proxied && !foreign.includes(match)) await provider.updateRecord(match.id, this.#record(host, match));
					continue;
				}
				const reuse = stale.findIndex((record) => record.type === address.type);
				if (reuse >= 0) {
					const [record] = stale.splice(reuse, 1);
					await provider.updateRecord(record!.id, this.#record(host, address));
				} else {
					entry.created.push((await provider.createRecord(this.#record(host, address))).id);
				}
			}
		} catch (error) {
			// A CNAME at the name (not listed here) makes the create fail. It may already be DNS-only.
			if (existing.length > 0 || !(error instanceof DnsProviderError) || error.retryable) throw error;
			const [status] = await this.#lookup(host);
			if (status === 'direct') return ['direct', 'Your own DNS-only record; Yoal leaves it alone.'];
			throw error;
		}
		for (const record of stale) {
			await this.#delete(provider, record.id);
			entry.created = entry.created.filter((id) => id !== record.id);
			entry.adopted = entry.adopted.filter((id) => id !== record.id);
		}
		return ['direct', null];
	}

	/** Undo what `#sync` did: delete created records, proxy adopted ones again. */
	async #release(host: string, entry: HostState): Promise<void> {
		if (entry.created.length + entry.adopted.length === 0) return;
		if (!this.#automatic()) throw new Error('the Cloudflare token is gone. Remove the record in Cloudflare.');
		const provider = await this.#provider(host);
		const existing = await provider.listRecords(host);
		for (const record of existing) {
			if (entry.created.includes(record.id)) await this.#delete(provider, record.id);
			else if (entry.adopted.includes(record.id) && !record.proxied)
				await provider.updateRecord(record.id, { ...this.#record(host, record), proxied: true });
		}
	}

	async #delete(provider: DnsProvider, id: string): Promise<void> {
		try {
			await provider.deleteRecord(id);
		} catch (error) {
			// Already gone is what we wanted.
			if (!(error instanceof DnsProviderError && error.status === 404)) throw error;
		}
	}

	#record(name: string, address: Pick<DnsRecord, 'type' | 'content'>): DnsRecordInput {
		return { name, type: address.type, content: address.content, ttl: RECORD_TTL, proxied: false, comment: RECORD_COMMENT };
	}

	/**
	 * The addresses this install answers on: the wildcard's own records, else the apex's or the
	 * platform host's, else the ingress nodes' public addresses.
	 */
	async #origin(): Promise<{ addresses: Array<Pick<DnsRecord, 'type' | 'content'>>; wildcard: boolean; proxied: boolean }> {
		const domain = this.ctx.config.contentDomain.toLowerCase();
		const platform = new URL(this.ctx.config.platformOrigin).hostname.toLowerCase();
		for (const name of [`*.${domain}`, domain, ...(isIpv4(platform) ? [] : [platform])]) {
			let records: DnsRecord[];
			try {
				records = await (await this.#provider(name.replace(/^\*\./, ''))).listRecords(name);
			} catch (error) {
				// The token may not cover the platform's zone; the content domain's must answer.
				if (name === platform && !(error instanceof DnsProviderError && error.retryable)) continue;
				throw error;
			}
			if (records.length > 0)
				return {
					addresses: records.map(({ type, content }) => ({ type, content })),
					wildcard: name.startsWith('*.'),
					proxied: records.some((record) => record.proxied),
				};
		}
		const ids = new Set(this.ctx.ingressSet.nodes());
		const addresses = this.ctx.db
			.select({ id: nodes.id, wgEndpoint: nodes.wgEndpoint, publicAddress: nodes.publicAddress })
			.from(nodes)
			.all()
			.filter((node) => ids.has(node.id))
			.map((node) => publicHost(node.wgEndpoint, node.publicAddress))
			.filter(Boolean)
			.map((content) => ({ type: content.includes(':') ? ('AAAA' as const) : ('A' as const), content }));
		return { addresses, wildcard: false, proxied: false };
	}

	/** Without a token: what public DNS says about a name the operator manages by hand. */
	async #lookup(host: string): Promise<[DirectUploadHostStatus, string | null]> {
		const addresses = await this.#dns.resolve4(host).catch(() => [] as string[]);
		if (addresses.length === 0) return ['missing', `Add a DNS-only A record for ${host} that points at this install.`];
		if (addresses.some(isCloudflareIpv4))
			return ['proxied', `Add a DNS-only (grey cloud) A record for ${host} that points at this install.`];
		return ['direct', null];
	}

	// ---------------------------------------------------------------------------- provider

	#automatic(): boolean {
		return this.ctx.config.dnsProvider === undefined ? Boolean(this.ctx.config.cloudflareApiToken) : this.ctx.config.dnsProvider !== null;
	}

	/** The client for the zone that holds `host`: each parent name in turn, longest first. */
	async #provider(host: string): Promise<DnsProvider> {
		if (this.ctx.config.dnsProvider) return this.ctx.config.dnsProvider;
		const apiToken = this.ctx.config.cloudflareApiToken;
		if (!apiToken) throw new Error('No Cloudflare DNS token is configured.');
		const labels = host.split('.');
		for (let index = 0; index < labels.length - 1; index += 1) {
			const zoneName = labels.slice(index).join('.');
			const known = this.#zones.get(zoneName);
			if (known) return known;
			const provider = new CloudflareDnsProvider({ apiToken, zoneName }, this.#fetch);
			if (await provider.hasZone()) {
				this.#zones.set(zoneName, provider);
				return provider;
			}
		}
		throw new DnsProviderError(`The Cloudflare token cannot see a zone for ${host}.`, false);
	}

	// ----------------------------------------------------------------------------- storage

	#state(): State {
		const stored = parseJson<Partial<State>>(this.#setting(STATE_KEY), {});
		return { hosts: stored.hosts ?? {}, checkedAt: stored.checkedAt ?? null };
	}

	#saveHost(host: string, entry: HostState | null): void {
		const state = this.#state();
		if (entry) state.hosts[host] = entry;
		else delete state.hosts[host];
		this.#saveSetting(STATE_KEY, state);
	}

	#setting(key: string): string | null {
		return this.ctx.db.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value ?? null;
	}

	#saveSetting(key: string, data: unknown): void {
		const value = JSON.stringify(data);
		const updatedAt = this.ctx.now();
		this.ctx.db
			.insert(settings)
			.values({ key, value, updatedAt })
			.onConflictDoUpdate({ target: settings.key, set: { value, updatedAt } })
			.run();
	}
}

function sameAddress(address: Pick<DnsRecord, 'type' | 'content'>, record: Pick<DnsRecord, 'type' | 'content'>): boolean {
	return address.type === record.type && address.content === record.content;
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
