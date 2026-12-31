import { eq } from 'drizzle-orm';
import { emailDomains, nodes } from '@yoal/db';
import {
	EMAIL_CATCH_ALL,
	EMAIL_INBOUND_LIMITS,
	EMAIL_REPUTATION,
	emailCheck,
	emailVerdict,
	explainEmailFailure,
	judgeRecipientReply,
	matchEmailRoute,
	parseAddress,
	type DeliverabilityCheck,
	type EmailAddressDiagnosis,
	type EmailBounceClass,
	type EmailCheck,
	type EmailCheckGroup,
	type EmailDiagnosis,
	type EmailEventKind,
	type EmailMessageView,
	type EmailOrgView,
	type EmailRecentProblem,
	type EmailRouteView,
	type MailHealth,
	type MailHostnames,
	type MailNodeStatus,
	type Principal,
} from '@yoal/contracts';
import { featureEnabled } from './config.ts';
import type { CoreContext } from './context.ts';
import type { EmailDnsResolver, EmailDomainRow } from './email.ts';
import { ValidationError } from './errors.ts';
import type { SmtpProber, SmtpProbeResult } from './smtp-probe.ts';

/**
 * Email → Troubleshoot (docs/EMAIL.md §9.1, D542). It looks at the settings, what the mail server
 * last reported, public DNS, and asks the mail server itself on port 25 whether it takes mail for
 * the org's addresses, which is the one check that shows what a sender really gets. Nothing is
 * sent and nothing is changed.
 */

/** What this needs from `EmailService`. */
export interface EmailDiagnosisHost {
	readonly dns: EmailDnsResolver;
	settings(): { nodeId: string | null; ip: string | null; paused: boolean; generation: number; hostnames: MailHostnames };
	/** When the mail settings last changed. */
	settingsChangedAt(): number | null;
	orgView(principal: Principal): EmailOrgView;
	judgeDomain(row: EmailDomainRow, found: DomainDns): DeliverabilityCheck[];
	listRoutes(principal: Principal): EmailRouteView[];
	inboxFull(orgId: string): boolean;
	isSuppressed(orgId: string, address: string): boolean;
	/** Confirmed single addresses, which the sandbox allows. */
	confirmedAddress(orgId: string, address: string): boolean;
	listMessages(principal: Principal, options: { recipient: string; limit: number }): EmailMessageView[];
}

export interface DomainDns {
	apexTxt: string[];
	dkim: string[];
	dmarcTxt: string[];
	mx: Array<{ exchange: string; priority: number }>;
}

interface MailReport {
	nodeId: string;
	agentVersion: string;
	at: number;
	health: MailHealth | null;
}

const DAY_MS = 86_400_000;
const DNS_TIMEOUT_MS = 4000;
/** An agent reports every 10 seconds; older than this, its report says nothing about now. */
const REPORT_STALE_MS = 60_000;
/** How long the mail node may take to pick up a change before that is a problem. */
const SETTINGS_LAG_MS = 60_000;
const OUTBOX_STUCK_MS = 2 * 60_000;
const QUEUE_OLD_MS = 60 * 60_000;
const PROBLEM_DAYS = 7;
const MAX_PROBLEMS = 12;
/** Domains checked in DNS and addresses asked about, per report. */
const MAX_DOMAINS = 20;
const MAX_PROBED = 15;
/** The same question gets the same answer for this long: pages are loaded on hover, and reloaded. */
const PROBE_CACHE_MS = 10_000;
const PROBES_PER_MINUTE = 20;
/** A name nobody uses, to ask a catch-all about. */
const CATCH_ALL_TEST = 'yoal-address-check';
/** Resolver answers that mean "no such record", as opposed to a lookup that failed. */
const NO_RECORD = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'DNS_ENOTFOUND', 'DNS_ENODATA']);

const host = (name: string) => name.trim().replace(/\.$/, '').toLowerCase();

type Probe = SmtpProbeResult | 'limited' | null;

export class EmailDiagnosisService {
	/** The mail server's last report. In memory: the next heartbeat brings it back after a restart. */
	private report: MailReport | null = null;
	private readonly probes = new Map<string, { at: number; result: Promise<SmtpProbeResult> }>();
	private readonly probeTimes = new Map<string, number[]>();

	constructor(
		private readonly ctx: CoreContext,
		private readonly host: EmailDiagnosisHost,
		private readonly probeSmtp: SmtpProber,
	) {}

	reportMailStatus(nodeId: string, agentVersion: string, status: MailNodeStatus): void {
		if (this.host.settings().nodeId !== nodeId) return;
		this.report = { nodeId, agentVersion, at: this.ctx.now(), health: status.health };
	}

	/** Everything that can be checked without being told an address. */
	async run(principal: Principal): Promise<EmailDiagnosis> {
		this.ctx.iam.require(principal, 'email:read', { type: 'org' });
		const checkedAt = new Date(this.ctx.now()).toISOString();
		const domains = this.domains(principal.orgId);
		const routes = this.host.listRoutes(principal);
		const receivingDomains = domains.filter((row) => row.receiving && row.verifiedAt !== null);

		const asked = routes.filter((route) => route.receiving && route.enabled).slice(0, MAX_PROBED);
		const [probe, domainGroups] = await Promise.all([
			this.probe(principal.orgId, asked.map((route) => this.probeAddress(route))),
			Promise.all(domains.slice(0, MAX_DOMAINS).map((row) => this.domainGroup(row))),
		]);
		const server = await this.serverChecks(probe, receivingDomains.length > 0);
		const groups: EmailCheckGroup[] = [
			{ id: 'server', title: 'Mail server', description: 'The machine that sends and receives mail for everyone on this platform.', checks: server },
			{ id: 'organisation', title: 'Your organisation', description: 'Whether your organisation may send, and how much.', checks: this.orgChecks(principal, receivingDomains.length > 0) },
			...(receivingDomains.length > 0 || routes.length > 0
				? [
						{
							id: 'addresses',
							title: 'Receiving addresses',
							description: 'Each address, asked of the mail server the way a sender asks. No mail is sent.',
							checks: this.addressChecks(receivingDomains, routes, asked, probe),
						},
					]
				: []),
			...domainGroups,
		].map((group) => ({ ...group, checks: this.forViewer(principal, group.checks) }));

		const checks = groups.flatMap((group) => group.checks);
		return {
			checkedAt,
			sending: domains.some((row) => row.sending)
				? emailVerdict(checks, 'sending')
				: { state: 'off', summary: domains.length === 0 ? 'No domain is set up yet.' : 'Sending is turned off for every domain.' },
			receiving:
				receivingDomains.length > 0
					? emailVerdict(checks, 'receiving')
					: { state: 'off', summary: 'No domain receives mail. Turn receiving on for a domain to use it.' },
			groups,
			problems: this.problems(principal.orgId),
			problemDays: PROBLEM_DAYS,
		};
	}

	/** Follow one address: mail coming in to it, and mail the org sends to it. */
	async address(principal: Principal, raw: string): Promise<EmailAddressDiagnosis> {
		this.ctx.iam.require(principal, 'email:read', { type: 'org' });
		const parsed = parseAddress(raw);
		if (!parsed) throw new ValidationError('Enter a full email address, such as sales@example.com.');
		const { address } = parsed;
		// Another org's domain is treated like any outside one: its existence here is not ours to tell.
		const row = this.domains(principal.orgId).find((entry) => entry.name === parsed.domain) ?? null;
		const messages = this.host.listMessages(principal, { recipient: address, limit: 5 });
		const [receiving, sending] = await Promise.all([
			row ? this.incoming(principal, row, address, parsed.local) : null,
			this.outgoing(principal, address, parsed.domain, row, messages),
		]);
		return {
			address,
			checkedAt: new Date(this.ctx.now()).toISOString(),
			receiving: receiving && this.forViewer(principal, receiving),
			sending: this.forViewer(principal, sending),
			messages,
		};
	}

	private domains(orgId: string): EmailDomainRow[] {
		return this.ctx.db.select().from(emailDomains).where(eq(emailDomains.orgId, orgId)).orderBy(emailDomains.name).all();
	}

	/** Members see that the mail server has a problem, not its internals or its commands. */
	private forViewer(principal: Principal, checks: EmailCheck[]): EmailCheck[] {
		if (this.ctx.platformIam.canAdminister(principal)) return checks;
		return checks.map((check) =>
			check.owner !== 'platform'
				? check
				: {
						...check,
						evidence: null,
						command: null,
						record: null,
						link: null,
						fix:
							check.state === 'pass' || check.state === 'info'
								? null
								: check.state === 'unknown'
									? 'Check again in a minute. If this stays, tell a platform admin.'
									: 'A platform admin has to fix this. Copy the report and send it to them.',
					},
		);
	}

	// ------------------------------------------------------------------ the mail server

	private async serverChecks(probe: Probe, receiving: boolean): Promise<EmailCheck[]> {
		const checks: EmailCheck[] = [];
		const add = (check: Parameters<typeof emailCheck>[0]) => void checks.push(emailCheck({ owner: 'platform', ...check }));
		const settings = this.host.settings();
		const page = { href: '/email/server', label: 'Mail server' };

		if (!featureEnabled(this.ctx.config, 'EMAIL')) {
			add({ id: 'feature', label: 'Email', state: 'fail', affects: 'both', summary: 'Email is turned off on this platform.', fix: 'Remove YOAL_FEATURE_EMAIL=0 from the control plane settings.' });
			return checks;
		}
		const node = settings.nodeId
			? this.ctx.db.select({ name: nodes.name, status: nodes.status }).from(nodes).where(eq(nodes.id, settings.nodeId)).get()
			: undefined;
		if (!node) {
			add({
				id: 'node',
				label: 'Mail server',
				state: 'fail',
				affects: 'both',
				summary: settings.nodeId ? 'The machine that was the mail server no longer exists.' : 'No machine has been chosen as the mail server, so nothing is sent or received.',
				fix: 'Choose one.',
				link: page,
			});
			return checks;
		}

		const online = node.status === 'online';
		const report = this.report?.nodeId === settings.nodeId && this.ctx.now() - this.report.at < REPORT_STALE_MS ? this.report : null;
		const health = report?.health ?? null;
		if (!online)
			add({ id: 'node', label: 'Mail server', state: 'fail', affects: 'both', summary: 'The machine that runs the mail server is offline. Mail you send waits here, and senders to you keep trying for a few days.', evidence: `${node.name} is ${node.status}`, fix: 'Bring the machine back online.', link: { href: '/nodes', label: 'Servers' } });
		else if (!report)
			add({ id: 'node', label: 'Mail server', state: 'unknown', affects: 'both', summary: 'The machine is online, but has not said how its mail server is doing.', fix: 'Check again in a minute. If this stays, update that machine: older versions never report it.', link: { href: '/nodes', label: 'Servers' } });
		else if (!health)
			add({ id: 'node', label: 'Mail server', state: 'fail', affects: 'both', summary: 'The machine is online, but the mail server on it does not answer.', fix: 'It may still be starting. If this stays, look at its log.', command: 'journalctl -u yoal-mail -n 100 --no-pager' });
		else add({ id: 'node', label: 'Mail server', state: 'pass', affects: 'both', summary: 'The mail server is running.' });

		if (report && health) {
			// The mail server is its own process: an update that didn't restart it leaves old code running.
			if (health.version !== report.agentVersion)
				add({ id: 'version', label: 'Version', state: 'warn', affects: 'both', summary: 'The mail server is still running an older version than the rest of the machine, so newer features may not work.', evidence: `mail server ${health.version ?? 'before 0.25.2'}, machine ${report.agentVersion}`, fix: 'Restart it. Sending and receiving pause for up to 30 seconds, and no mail is lost.', command: 'systemctl restart yoal-mail' });
			else add({ id: 'version', label: 'Version', state: 'pass', affects: 'both', summary: 'The mail server runs the installed version.' });

			const changedAt = this.host.settingsChangedAt();
			if ((health.generation ?? -1) < settings.generation && (changedAt === null || this.ctx.now() - changedAt > SETTINGS_LAG_MS))
				add({ id: 'settings', label: 'Settings', state: 'fail', affects: 'both', summary: 'The mail server has not picked up the latest addresses and domains.', evidence: `has ${health.generation ?? 'none'}, newest is ${settings.generation}`, fix: "Look for errors in the machine's agent log.", command: 'journalctl -u yoal-agent -n 200 --no-pager | grep -i mail' });

			if (!health.tls)
				add({ id: 'certificate', label: 'Certificate', state: 'fail', affects: 'sending', summary: `There is no certificate for ${settings.hostnames.submission} yet, so apps cannot send over SMTP. Sending over the API works.`, fix: 'Check that this name points at the mail server and is not proxied.', record: settings.ip ? { type: 'A', name: settings.hostnames.submission, value: settings.ip } : null });
			if (health.spamFilter === 'down')
				add({ id: 'spam-filter', label: 'Spam filter', state: 'warn', affects: 'receiving', summary: 'The spam filter does not answer. Mail still arrives, but without a spam score.', fix: 'It starts again by itself every few minutes. If this stays, look at its log.', command: 'journalctl -u yoal-mail-filter -n 50 --no-pager' });

			const waiting = health.queued + health.deferred;
			const oldest = health.oldestQueuedAt ? this.ctx.now() - Date.parse(health.oldestQueuedAt) : 0;
			if (waiting > 0 && oldest > QUEUE_OLD_MS && !settings.paused)
				add({ id: 'queue', label: 'Outgoing queue', state: 'warn', affects: 'sending', summary: 'Some mail has been waiting to be delivered for over an hour. A few slow receivers are normal; many mean something is wrong.', evidence: `${waiting} waiting, the oldest since ${health.oldestQueuedAt}`, fix: 'If many wait, check that outgoing port 25 is open where the machine is hosted.', command: "timeout 8 bash -c '</dev/tcp/gmail-smtp-in.l.google.com/25' && echo open || echo blocked" });
		}
		if (settings.paused)
			add({ id: 'paused', label: 'Sending on this platform', state: 'fail', affects: 'sending', summary: 'A platform admin paused sending for everyone.', fix: 'Resume it.', link: page });

		checks.push(...this.portChecks(probe, health, online, receiving));
		checks.push(...(await this.serverDns(settings)));
		return checks;
	}

	private portChecks(probe: Probe, health: MailHealth | null, online: boolean, receiving: boolean): EmailCheck[] {
		const { ip, hostnames } = this.host.settings();
		const base = { id: 'port', label: 'Port 25', affects: 'receiving' as const, owner: 'platform' as const };
		if (!ip) return [emailCheck({ ...base, state: 'warn', summary: "The mail server's public address is not known, so it cannot be tested.", fix: 'Set it.', link: { href: '/email/server', label: 'Mail server' } })];
		if (probe === 'limited' || probe === null) return [emailCheck({ ...base, state: 'unknown', summary: 'Checked too often just now.', fix: 'Check again in a minute.' })];
		if (probe.error) {
			const listening = health?.listeners.some((listener) => listener.name === 'inbound' && listener.ok) ?? false;
			const evidence = { refused: 'connection refused', timeout: 'no answer within 8 seconds', dropped: 'the connection was closed', unexpected: `unexpected answer${probe.greeting ? `: ${probe.greeting}` : ''}` }[probe.error];
			return [
				emailCheck({
					...base,
					// Without a receiving domain only bounces and spam complaints come in here.
					state: receiving ? 'fail' : 'warn',
					summary: listening
						? `The mail server is running, but it cannot be reached at ${ip} on port 25. ${receiving ? 'Mail to you cannot arrive.' : 'Bounces cannot come back.'}`
						: `Nothing answers at ${ip} on port 25. ${receiving ? 'Mail to you cannot arrive.' : 'Bounces cannot come back.'}`,
					evidence,
					fix: listening || !online ? 'Open port 25 for incoming connections in the firewall and at your hosting provider.' : 'Check that the mail server runs, then that port 25 is open for incoming connections.',
				}),
			];
		}
		const checks = [
			emailCheck({ ...base, state: 'pass', summary: 'The mail server answers. This was tested from the control plane, so a firewall that only blocks the outside would not show here.', evidence: probe.greeting }),
		];
		if (!probe.starttls)
			checks.push(emailCheck({ id: 'starttls', label: 'Encryption', state: 'warn', affects: 'receiving', owner: 'platform', summary: 'The mail server does not offer encryption, so senders that insist on it will not deliver.', fix: `It needs the certificate for ${hostnames.submission}.` }));
		const name = probe.greeting?.split(/\s/)[0] ?? '';
		if (host(name) !== host(hostnames.helo))
			checks.push(emailCheck({ id: 'greeting', label: 'Greeting name', state: 'warn', affects: 'both', owner: 'platform', summary: `The mail server introduces itself as "${name}" instead of ${hostnames.helo}. Mail still arrives, but some checkers mark it down.`, evidence: probe.greeting, fix: 'Update the mail server and restart it.', command: 'systemctl restart yoal-mail' }));
		return checks;
	}

	/** The names every domain on the platform leans on. */
	private async serverDns(settings: { ip: string | null; hostnames: MailHostnames }): Promise<EmailCheck[]> {
		const { ip, hostnames } = settings;
		if (!ip) return [];
		const { dns } = this.host;
		const [mx, helo, ptr] = await Promise.all([
			dns.resolve4 ? this.lookup(dns.resolve4(hostnames.mx)) : undefined,
			dns.resolve4 ? this.lookup(dns.resolve4(hostnames.helo)) : undefined,
			dns.reverse ? this.lookup(dns.reverse(ip)) : undefined,
		]);
		const checks: EmailCheck[] = [];
		const base = { owner: 'platform' as const };
		if (mx !== undefined) {
			const label = "The mail server's name";
			const record = { type: 'A' as const, name: hostnames.mx, value: ip };
			if (mx === null) checks.push(emailCheck({ ...base, id: 'mx-host', label, state: 'unknown', affects: 'receiving', summary: `DNS did not answer about ${hostnames.mx}.`, fix: 'Check again in a minute.' }));
			else if (mx.includes(ip)) checks.push(emailCheck({ ...base, id: 'mx-host', label, state: 'pass', affects: 'receiving', summary: `${hostnames.mx} points at the mail server.` }));
			else
				checks.push(
					emailCheck({
						...base,
						id: 'mx-host',
						label,
						state: 'fail',
						affects: 'receiving',
						summary: mx.length === 0 ? `${hostnames.mx} has no address in DNS, so senders cannot find the mail server.` : `${hostnames.mx} points somewhere else, so mail goes to the wrong machine.`,
						evidence: mx.join(', ') || null,
						fix: 'Publish this record. In Cloudflare it must be "DNS only", because the proxy does not pass mail on.',
						record,
					}),
				);
		}
		if (ptr !== undefined) {
			const label = 'Reverse DNS';
			const record = { type: 'PTR' as const, name: ip, value: hostnames.helo };
			const named = ptr?.some((name) => host(name) === host(hostnames.helo)) ?? false;
			if (ptr === null) checks.push(emailCheck({ ...base, id: 'ptr', label, state: 'unknown', affects: 'sending', summary: `DNS did not answer about ${ip}.`, fix: 'Check again in a minute.' }));
			else if (!named)
				checks.push(emailCheck({ ...base, id: 'ptr', label, state: 'fail', affects: 'sending', summary: `${ptr.length === 0 ? `${ip} has no name` : `${ip} has another name`} in reverse DNS. Gmail, Outlook and others refuse or junk mail from it.`, evidence: ptr.join(', ') || null, fix: "Set it in your hosting provider's panel, not at your domain's DNS host.", record }));
			else if (helo && !helo.includes(ip))
				checks.push(emailCheck({ ...base, id: 'ptr', label, state: 'fail', affects: 'sending', summary: `${ip} is named ${hostnames.helo}, but that name does not point back. Receivers want both.`, evidence: helo.join(', ') || null, fix: 'Publish this record.', record: { type: 'A', name: hostnames.helo, value: ip } }));
			else checks.push(emailCheck({ ...base, id: 'ptr', label, state: 'pass', affects: 'sending', summary: `${ip} is named ${hostnames.helo}.` }));
		}
		return checks;
	}

	// ------------------------------------------------------------------ the organisation

	private orgChecks(principal: Principal, receiving: boolean): EmailCheck[] {
		const org = this.host.orgView(principal);
		const checks: EmailCheck[] = [];
		const add = (check: Parameters<typeof emailCheck>[0]) => void checks.push(emailCheck(check));
		if (org.state === 'paused')
			add({ id: 'org-state', label: 'Sending', state: 'fail', affects: 'sending', summary: `Sending is paused for your organisation. ${org.pausedReason ?? ''}`.trim(), fix: 'Fix the cause, then ask a platform admin to resume it.' });
		else if (org.state === 'sandbox')
			add({ id: 'org-state', label: 'Sandbox', state: 'warn', affects: 'sending', summary: 'You can only send to your own domains and to addresses that confirmed a link. Everything else is refused.', fix: 'Ask for production access to send to anyone.', link: { href: '/email/sandbox', label: 'Sandbox' } });
		else add({ id: 'org-state', label: 'Sending', state: 'pass', affects: 'sending', summary: 'Your organisation can send to anyone.' });

		const used = `${org.sentToday.toLocaleString('en')} of ${org.perDay.toLocaleString('en')} sent today`;
		if (org.sentToday >= org.perDay)
			add({ id: 'quota', label: 'Daily limit', state: 'fail', affects: 'sending', summary: `The daily limit is reached, so new mail is refused until midnight UTC. ${used}.`, fix: 'Wait, or ask a platform admin to raise it.' });
		else if (org.sentToday >= org.perDay * 0.8) add({ id: 'quota', label: 'Daily limit', state: 'warn', affects: 'sending', summary: `Close to the daily limit: ${used}.`, fix: 'Ask a platform admin to raise it if you need more.' });
		else add({ id: 'quota', label: 'Daily limit', state: 'pass', affects: 'sending', summary: `${used}.` });

		if (org.state !== 'paused' && org.windowMessages >= EMAIL_REPUTATION.minMessages) {
			const percent = (rate: number | null) => `${((rate ?? 0) * 100).toFixed(2)}%`;
			const evidence = `${percent(org.bounceRate)} bounced, ${percent(org.complaintRate)} marked as spam`;
			if ((org.bounceRate ?? 0) >= EMAIL_REPUTATION.bounceWarn || (org.complaintRate ?? 0) >= EMAIL_REPUTATION.complaintWarn)
				add({ id: 'reputation', label: 'Reputation', state: 'warn', affects: 'sending', summary: `Many of your messages bounce or are marked as spam. Sending pauses by itself at ${EMAIL_REPUTATION.bouncePause * 100}% bounces or ${EMAIL_REPUTATION.complaintPause * 100}% complaints.`, evidence, fix: 'Remove old addresses from your lists, and only mail people who asked for it.', link: { href: '/email/activity', label: 'Activity' } });
			else add({ id: 'reputation', label: 'Reputation', state: 'pass', affects: 'sending', summary: 'Few of your messages bounce or are marked as spam.', evidence });
		}

		const stuck = this.stuckOutbox(principal.orgId);
		if (stuck.count > 0)
			add({ id: 'outbox', label: 'Waiting to leave', state: 'fail', affects: 'sending', owner: 'platform', summary: `${stuck.count} ${stuck.count === 1 ? 'message is' : 'messages are'} waiting because the mail server has not picked ${stuck.count === 1 ? 'it' : 'them'} up.`, evidence: `the oldest since ${new Date(stuck.oldest!).toISOString()}`, fix: 'Fix the mail server checks above.' });
		if (receiving && this.host.inboxFull(principal.orgId)) checks.push(this.inboxFullCheck());
		return checks;
	}

	private inboxFullCheck(): EmailCheck {
		return emailCheck({ id: 'inbox-full', label: 'Inbox space', state: 'fail', affects: 'receiving', summary: `The inbox has reached ${EMAIL_INBOUND_LIMITS.inboxBytes / 1024 ** 3} GiB, so new mail is put off. Senders keep trying for a few days.`, fix: 'Delete messages you no longer need.', link: { href: '/email/inbox', label: 'Inbox' } });
	}

	private stuckOutbox(orgId: string): { count: number; oldest: number | null } {
		return this.ctx.sqlite
			.query<{ count: number; oldest: number | null }, [string, number]>('SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM email_outbox WHERE org_id = ? AND created_at < ?')
			.get(orgId, this.ctx.now() - OUTBOX_STUCK_MS)!;
	}

	// ------------------------------------------------------------------ domains

	/** The lookup's answer, `[]` when there is no such record, null when DNS did not answer. */
	private async lookup<T>(answer: Promise<T[]>): Promise<T[] | null> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<null>((done) => {
			timer = setTimeout(() => done(null), DNS_TIMEOUT_MS);
		});
		try {
			return await Promise.race([answer.catch((error: { code?: string }) => (NO_RECORD.has(error?.code ?? '') ? [] : null)), timeout]);
		} finally {
			clearTimeout(timer);
		}
	}

	private async text(name: string): Promise<string[] | null> {
		return (await this.lookup(this.host.dns.resolveTxt(name)))?.map((chunks) => chunks.join('')) ?? null;
	}

	private async domainGroup(row: EmailDomainRow): Promise<EmailCheckGroup> {
		return {
			id: `domain:${row.name}`,
			title: row.name,
			description: [row.sending ? 'Sends' : 'Does not send', row.receiving ? 'receives' : 'does not receive'].join(', ') + '. Looked up in public DNS just now.',
			checks: await this.domainChecks(row),
		};
	}

	private async domainChecks(row: EmailDomainRow): Promise<EmailCheck[]> {
		const [apexTxt, dkim, dmarcTxt, mx] = await Promise.all([
			this.text(row.name),
			this.text(`${row.dkimSelector}._domainkey.${row.name}`),
			this.text(`_dmarc.${row.name}`),
			this.lookup(this.host.dns.resolveMx(row.name)),
		]);
		const answered: Record<string, boolean> = { spf: apexTxt !== null, dkim: dkim !== null, dmarc: dmarcTxt !== null, mx: mx !== null };
		const link = { href: `/email/domains/${encodeURIComponent(row.name)}`, label: 'Domain settings' };
		const checks: EmailCheck[] = [];
		if (row.verifiedAt === null)
			checks.push(emailCheck({ id: 'verified', label: 'Verified', state: 'fail', affects: 'both', summary: 'This domain has never been verified, so it cannot send or receive.', fix: 'Publish the DKIM record below, then press Check now on the domain.', link }));
		else if (row.status !== 'verified')
			checks.push(emailCheck({ id: 'verified', label: 'Verified', state: 'fail', affects: 'sending', summary: 'This domain lost its DKIM record, so sending from it stopped.', fix: 'Put the DKIM record below back, then press Check now on the domain.', link }));
		if (!row.sending) checks.push(emailCheck({ id: 'sending', label: 'Sending', state: 'info', affects: 'sending', summary: 'Sending from this domain is turned off.', link }));

		for (const check of this.host.judgeDomain(row, { apexTxt: apexTxt ?? [], dkim: dkim ?? [], dmarcTxt: dmarcTxt ?? [], mx: mx ?? [] })) {
			// Reverse DNS belongs to the server, not to each domain.
			if (check.key === 'ptr') continue;
			const affects = check.key === 'mx' && row.receiving ? 'receiving' : 'sending';
			if (!answered[check.key]) {
				checks.push(emailCheck({ id: check.key, label: check.label, state: 'unknown', affects, summary: 'DNS did not answer.', fix: 'Check again in a minute.' }));
				continue;
			}
			const elsewhere = check.key === 'mx' && row.receiving && check.state === 'pass' ? (mx ?? []).map((entry) => host(entry.exchange)).filter((name) => name !== this.host.settings().hostnames.mx) : [];
			if (elsewhere.length > 0) {
				checks.push(emailCheck({ id: 'mx', label: 'MX', state: 'warn', affects, summary: 'Another mail server is listed too, so some of your mail may go there instead.', evidence: check.found.join(', '), fix: `Remove ${elsewhere.join(', ')} from the MX records.`, link }));
				continue;
			}
			checks.push(
				emailCheck({
					id: check.key,
					label: check.label,
					state: this.asProblem(row, affects, check),
					affects,
					summary: check.summary,
					evidence: check.found.join('\n') || null,
					fix: check.state === 'pass' ? null : (check.fixNote ?? (check.fix ? "Publish this record at your domain's DNS host. It can take a few minutes to show up." : null)),
					record: check.fix,
					link: check.state === 'pass' ? null : link,
				}),
			);
		}
		return checks;
	}

	/** A record can be worth improving (the domain's own page says so) without being why mail fails. */
	private asProblem(row: EmailDomainRow, affects: EmailCheck['affects'], check: DeliverabilityCheck): EmailCheck['state'] {
		if (check.state === 'pass') return 'pass';
		// A domain that doesn't send is not harmed by what only matters for sending.
		if (affects === 'sending' && !row.sending) return 'info';
		// A DMARC policy that is only monitoring, or partly applied, never stops the domain's own mail.
		return check.key === 'dmarc' && check.state === 'warn' ? 'info' : check.state;
	}

	// ------------------------------------------------------------------ receiving

	private probeAddress(route: EmailRouteView): string {
		return route.catchAll ? `${CATCH_ALL_TEST}@${route.domain}` : route.address;
	}

	private addressChecks(domains: EmailDomainRow[], routes: EmailRouteView[], asked: EmailRouteView[], probe: Probe): EmailCheck[] {
		const checks: EmailCheck[] = [];
		const link = { href: '/email/addresses', label: 'Addresses' };
		for (const domain of domains)
			if (!routes.some((route) => route.domain === domain.name))
				checks.push(emailCheck({ id: `none:${domain.name}`, label: domain.name, state: 'fail', affects: 'receiving', summary: 'This domain receives mail, but has no addresses, so everything is put off.', fix: 'Add an address, or a catch-all for every address.', link }));

		for (const route of routes) {
			const base = { id: route.address, label: route.catchAll ? `Every other address at ${route.domain}` : route.address, affects: 'receiving' as const };
			if (!route.enabled) checks.push(emailCheck({ ...base, state: 'info', summary: 'Turned off, so its mail is refused.', link }));
			else if (!route.receiving) checks.push(emailCheck({ ...base, state: 'warn', summary: `Gets no mail here, because receiving is off for ${route.domain}.`, fix: 'Turn receiving on for the domain.', link: { href: `/email/domains/${encodeURIComponent(route.domain)}`, label: 'Domain settings' } }));
			else if (asked.includes(route)) checks.push(emailCheck({ ...base, ...this.probed(this.probeAddress(route), probe) }));
			else checks.push(emailCheck({ ...base, state: 'info', summary: `Not asked about: only the first ${MAX_PROBED} are. Check it by itself above.` }));
			const forwards = route.enabled && route.receiving ? this.forwardCheck(route) : null;
			if (forwards) checks.push(forwards);
		}
		if (domains.length > 0) checks.push(this.lastArrival('last-arrival', 'Last arrival', routes));
		return checks;
	}

	/** What the mail server said about one address, or why it could not be asked. */
	private probed(address: string, probe: Probe): Pick<EmailCheck, 'state' | 'summary'> & Partial<EmailCheck> {
		if (probe === 'limited') return { state: 'unknown', summary: 'Checked too often just now.', fix: 'Check again in a minute.' };
		const reply = probe?.replies.find((entry) => entry.address === address);
		if (!reply) return { state: 'unknown', summary: 'The mail server could not be asked. See its checks.' };
		const judged = judgeRecipientReply(address, reply.code, reply.reply);
		if (address.startsWith(`${CATCH_ALL_TEST}@`) && judged.state === 'pass') return { ...judged, summary: 'The mail server takes mail for any address.' };
		return judged.owner === 'platform' && judged.state === 'fail' ? { ...judged, command: 'systemctl restart yoal-mail' } : judged;
	}

	private forwardCheck(route: EmailRouteView): EmailCheck | null {
		const stopped = route.forwardTo.filter((target) => target.status !== 'verified');
		if (stopped.length === 0) return null;
		const pending = stopped.filter((target) => target.status === 'pending').map((target) => target.address);
		const blocked = stopped.filter((target) => target.status === 'suppressed').map((target) => target.address);
		const say = [
			...(pending.length > 0 ? [`${pending.join(', ')} has not opened the confirmation link`] : []),
			...(blocked.length > 0 ? [`${blocked.join(', ')} is blocked after a bounce or spam complaint`] : []),
		];
		return emailCheck({
			id: `forward:${route.address}`,
			label: `Forwarding from ${route.address}`,
			state: 'warn',
			affects: 'receiving',
			summary: `Mail is not forwarded everywhere: ${say.join('; ')}.`,
			fix: pending.length > 0 ? 'Ask them to open the link, or send it again from Addresses.' : 'Remove the address under Suppressions if it works again.',
			link: pending.length > 0 ? { href: '/email/addresses', label: 'Addresses' } : { href: '/email/suppressions', label: 'Suppressions' },
		});
	}

	private lastArrival(id: string, label: string, routes: EmailRouteView[]): EmailCheck {
		const last = routes.map((route) => route.lastReceivedAt).filter((at) => at !== null).sort().at(-1) ?? null;
		return last
			? emailCheck({ id, label, state: 'info', affects: 'receiving', summary: `Mail last arrived on ${new Date(last).toUTCString().replace('GMT', 'UTC')}.` })
			: emailCheck({ id, label, state: 'info', affects: 'receiving', summary: 'Nothing has arrived yet. Send a message from an outside account, such as Gmail, to test the whole way in.' });
	}

	private async incoming(principal: Principal, row: EmailDomainRow, address: string, local: string): Promise<EmailCheck[]> {
		const affects = 'receiving' as const;
		const domainLink = { href: `/email/domains/${encodeURIComponent(row.name)}`, label: 'Domain settings' };
		const mx = await this.lookup(this.host.dns.resolveMx(row.name));
		const ours = this.host.settings().hostnames.mx;
		const names = (mx ?? []).map((entry) => host(entry.exchange));
		if (row.verifiedAt === null) return [emailCheck({ id: 'verified', label: 'Domain', state: 'fail', affects, summary: `${row.name} is not verified yet, so it cannot receive.`, fix: 'Publish its records first.', link: domainLink })];
		if (!row.receiving) {
			const other = names.filter((name) => name !== ours);
			return [
				other.length > 0
					? emailCheck({ id: 'receiving', label: 'Domain', state: 'info', affects, summary: `Mail for ${row.name} goes to another provider, not to Yoal. Look for the problem there.`, evidence: other.join(', '), link: domainLink })
					: emailCheck({ id: 'receiving', label: 'Domain', state: 'fail', affects, summary: `Receiving is off for ${row.name}, so nobody can mail this address.`, fix: 'Turn receiving on for the domain.', link: domainLink }),
			];
		}

		const checks = [emailCheck({ id: 'receiving', label: 'Domain', state: 'pass', affects, summary: `${row.name} receives mail here.` })];
		if (mx === null) checks.push(emailCheck({ id: 'mx', label: 'Where senders deliver', state: 'unknown', affects, summary: 'DNS did not answer.', fix: 'Check again in a minute.' }));
		else if (!names.includes(ours))
			checks.push(emailCheck({ id: 'mx', label: 'Where senders deliver', state: 'fail', affects, summary: names.length === 0 ? `${row.name} has no MX record, so senders do not know where to deliver.` : `Senders deliver to ${names.join(', ')}, not to Yoal.`, evidence: names.join(', ') || null, fix: "Publish this record at your domain's DNS host. It can take a few minutes to show up.", record: { type: 'MX', name: row.name, value: ours, priority: 10 }, link: domainLink }));
		else checks.push(emailCheck({ id: 'mx', label: 'Where senders deliver', state: names.length > 1 ? 'warn' : 'pass', affects, summary: names.length > 1 ? 'Another mail server is listed too, so some of your mail may go there instead.' : 'Senders are told to deliver to Yoal.', evidence: names.length > 1 ? names.join(', ') : null, fix: names.length > 1 ? 'Remove the other MX records.' : null }));

		const link = { href: '/email/addresses', label: 'Addresses' };
		const routes = this.host.listRoutes(principal).filter((route) => route.domain === row.name);
		const route = matchEmailRoute(routes.map((entry) => ({ entry, localPart: entry.catchAll ? EMAIL_CATCH_ALL : parseAddress(entry.address)!.local.toLowerCase() })), local)?.entry ?? null;
		if (!route) {
			checks.push(emailCheck({ id: 'route', label: 'Address', state: 'fail', affects, summary: `${address} is not set up, and ${row.name} has no catch-all, so senders get their mail back.`, fix: 'Add the address, or a catch-all.', link }));
			return checks;
		}
		if (!route.enabled) {
			checks.push(emailCheck({ id: 'route', label: 'Address', state: 'fail', affects, summary: `${route.catchAll ? 'The catch-all' : route.address} is turned off, so its mail is refused.`, fix: 'Turn it on.', link }));
			return checks;
		}
		checks.push(emailCheck({ id: 'route', label: 'Address', state: 'pass', affects, summary: route.catchAll ? 'Not set up by itself, so the catch-all takes its mail.' : route.address === address.toLowerCase() ? 'Set up and turned on.' : `Mail for it goes to ${route.address}.` }));
		const working = route.forwardTo.filter((target) => target.status === 'verified').map((target) => target.address);
		checks.push(
			!route.keep && working.length === 0
				? emailCheck({ id: 'destination', label: 'Where its mail goes', state: 'fail', affects, summary: 'It only forwards, and nobody it forwards to can take mail now.', fix: 'Ask them to open the confirmation link, or keep a copy in the inbox.', link })
				: emailCheck({ id: 'destination', label: 'Where its mail goes', state: 'pass', affects, summary: `${[...(route.keep ? ['Kept in the inbox'] : []), ...(working.length > 0 ? [`${route.keep ? 'forwarded' : 'Forwarded'} to ${working.join(', ')}`] : [])].join(' and ')}. Suspected spam is not forwarded: look for it in the inbox.` }),
		);
		const forwards = this.forwardCheck(route);
		if (forwards && (route.keep || working.length > 0)) checks.push(forwards);
		if (route.keep && this.host.inboxFull(principal.orgId)) checks.push(this.inboxFullCheck());

		const probe = await this.probe(principal.orgId, [address]);
		if (probe !== null && probe !== 'limited' && probe.error) checks.push(...this.portChecks(probe, this.report?.health ?? null, true, true));
		else checks.push(emailCheck({ id: 'probe', label: "The mail server's answer", affects, ...this.probed(address, probe) }));
		checks.push(this.lastArrival('last-arrival', 'Last arrival', [route]));
		return checks;
	}

	// ------------------------------------------------------------------ sending to one address

	private async outgoing(principal: Principal, address: string, domain: string, own: EmailDomainRow | null, messages: EmailMessageView[]): Promise<EmailCheck[]> {
		const affects = 'sending' as const;
		const checks: EmailCheck[] = [];
		const { orgId } = principal;
		const org = this.host.orgView(principal);
		if (org.state === 'paused') checks.push(emailCheck({ id: 'org-state', label: 'Allowed to send', state: 'fail', affects, summary: `Sending is paused for your organisation. ${org.pausedReason ?? ''}`.trim(), fix: 'Fix the cause, then ask a platform admin to resume it.' }));
		else if (org.state === 'sandbox' && !(own?.sending && own.status === 'verified') && !this.host.confirmedAddress(orgId, address))
			checks.push(emailCheck({ id: 'org-state', label: 'Allowed to send', state: 'fail', affects, summary: 'Your organisation is in the sandbox, and this address has not confirmed that it wants your mail.', fix: 'Add it as a sandbox recipient, or ask for production access.', link: { href: '/email/sandbox', label: 'Sandbox' } }));
		else checks.push(emailCheck({ id: 'org-state', label: 'Allowed to send', state: 'pass', affects, summary: 'Your organisation may send to this address.' }));

		if (this.host.isSuppressed(orgId, address))
			checks.push(emailCheck({ id: 'suppressed', label: 'Blocked addresses', state: 'fail', affects, summary: 'This address is blocked, because it bounced or complained before, or somebody blocked it. Mail to it is not sent.', fix: 'Remove it if it works again. If it is not in your list, the whole platform blocks it: ask a platform admin.', link: { href: '/email/suppressions', label: 'Suppressions' } }));
		else checks.push(emailCheck({ id: 'suppressed', label: 'Blocked addresses', state: 'pass', affects, summary: 'Not blocked.' }));

		if (!own?.receiving) checks.push(await this.recipientDomain(domain));

		const last = messages[0];
		const recipient = last?.recipients.find((entry) => entry.address.toLowerCase() === address.toLowerCase());
		if (!last || !recipient) checks.push(emailCheck({ id: 'last-message', label: 'Last message', state: 'info', affects, summary: 'Nothing was sent to it in the last 30 days. If your app thinks it sent something, Yoal never got it: check the app and its credentials.', link: { href: '/email/credentials', label: 'SMTP credentials' } }));
		else {
			const link = { href: `/email/activity/${last.id}`, label: 'Open message' };
			if (recipient.status === 'delivered')
				checks.push(emailCheck({ id: 'last-message', label: 'Last message', state: 'pass', affects, summary: "Their mail server took it. If they can't find it, it is most likely in their spam folder.", evidence: recipient.lastResponse, link }));
			else if (recipient.status === 'accepted')
				checks.push(emailCheck({ id: 'last-message', label: 'Last message', state: 'info', affects, summary: 'On its way: it has not been delivered or refused yet.', evidence: recipient.lastResponse, link }));
			else {
				const why = explainEmailFailure(recipient.status, this.bounceClass(last.id, address), recipient.lastResponse);
				checks.push(emailCheck({ id: 'last-message', label: 'Last message', state: recipient.status === 'deferred' ? 'warn' : 'fail', affects, summary: `${why.title}. ${why.explanation}`, evidence: recipient.lastResponse, fix: why.fix, link }));
			}
		}
		return checks;
	}

	/** Whether the recipient's domain takes mail at all (RFC 5321 §5.1, null MX RFC 7505). */
	private async recipientDomain(domain: string): Promise<EmailCheck> {
		const base = { id: 'recipient-domain', label: "The recipient's domain", affects: 'sending' as const };
		const mx = await this.lookup(this.host.dns.resolveMx(domain));
		if (mx === null) return emailCheck({ ...base, state: 'unknown', summary: `DNS did not answer about ${domain}.`, fix: 'Check again in a minute.' });
		const names = mx.map((entry) => host(entry.exchange));
		if (names.length > 0 && names.every((name) => name === '')) return emailCheck({ ...base, state: 'fail', summary: `${domain} says it does not take mail at all.`, fix: 'Check the address.' });
		if (names.length > 0) return emailCheck({ ...base, state: 'pass', summary: `${domain} takes mail.`, evidence: names.join(', ') });
		const address = this.host.dns.resolve4 ? await this.lookup(this.host.dns.resolve4(domain)) : null;
		if (address === null) return emailCheck({ ...base, state: 'warn', summary: `${domain} has no MX record.`, fix: 'Check the address for typing mistakes.' });
		return address.length > 0
			? emailCheck({ ...base, state: 'warn', summary: `${domain} has no MX record. Mail goes to its web server instead, which often does not take any.`, fix: 'Check the address for typing mistakes.' })
			: emailCheck({ ...base, state: 'fail', summary: `${domain} does not exist or has no mail server.`, fix: 'Check the address for typing mistakes.' });
	}

	private bounceClass(messageId: string, address: string): EmailBounceClass | null {
		return (
			this.ctx.sqlite
				.query<{ bounce_class: EmailBounceClass | null }, [string, string]>('SELECT bounce_class FROM email_recipients WHERE message_id = ? AND lower(address) = lower(?)')
				.get(messageId, address)?.bounce_class ?? null
		);
	}

	private problems(orgId: string): EmailRecentProblem[] {
		const rows = this.ctx.sqlite
			.query<{ status: EmailEventKind; bounce_class: EmailBounceClass | null; address: string; last_response: string | null; message_id: string; updated_at: number }, [string, number]>(
				`SELECT status, bounce_class, address, last_response, message_id, updated_at FROM email_recipients
				 WHERE org_id = ? AND created_at >= ? AND status IN ('bounced', 'rejected', 'deferred', 'complained', 'suppressed')
				 ORDER BY updated_at DESC LIMIT 2000`,
			)
			.all(orgId, this.ctx.now() - PROBLEM_DAYS * DAY_MS);
		const groups = new Map<string, EmailRecentProblem>();
		for (const row of rows) {
			const why = explainEmailFailure(row.status, row.bounce_class, row.last_response);
			const known = groups.get(why.title);
			if (known) {
				known.count++;
				continue;
			}
			groups.set(why.title, {
				status: row.status,
				bounceClass: row.bounce_class,
				...why,
				count: 1,
				lastAt: new Date(row.updated_at).toISOString(),
				example: { messageId: row.message_id, address: row.address, response: row.last_response },
			});
		}
		return [...groups.values()].slice(0, MAX_PROBLEMS);
	}

	// ------------------------------------------------------------------ asking the mail server

	/** Null when there is no mail server to ask; `limited` when this org asked too often. */
	private async probe(orgId: string, addresses: string[]): Promise<Probe> {
		const { nodeId, ip, hostnames } = this.host.settings();
		if (!nodeId || !ip || !featureEnabled(this.ctx.config, 'EMAIL')) return null;
		const now = this.ctx.now();
		for (const [key, entry] of this.probes) if (now - entry.at >= PROBE_CACHE_MS) this.probes.delete(key);
		const key = `${orgId}\0${ip}\0${addresses.join('\0')}`;
		const cached = this.probes.get(key);
		if (cached) return cached.result;
		// Each probe is a connection to a server the whole platform shares.
		const recent = (this.probeTimes.get(orgId) ?? []).filter((at) => now - at < 60_000);
		if (recent.length >= PROBES_PER_MINUTE) return 'limited';
		this.probeTimes.set(orgId, [...recent, now]);
		const result = this.probeSmtp({ host: ip, port: 25, helo: hostnames.helo, recipients: addresses });
		this.probes.set(key, { at: now, result });
		return result;
	}
}
