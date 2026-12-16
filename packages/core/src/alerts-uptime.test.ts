import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { alertRuleTemplate, recommendedProjectRules, recurringSilenceActive, recurringSilenceNext, type AlertRuleInput } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import type { AlertMessage, Notifier } from './config.ts';
import { channelTarget } from './alert-channels.ts';
import { egressProblem } from './egress.ts';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { renderStatusPage } from './status-pages.ts';

/** Recurring silences, uptime checks, org channels, recommended alerts and status pages (D420–D426). */
const dir = mkdtempSync(join(tmpdir(), 'yoal-uptime-'));
const opened = createDb({ path: ':memory:' });
const store = new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123');
let clock = Date.parse('2026-12-14T10:00:00Z');
const platformSent: AlertMessage[] = [];
const platform: Notifier = {
	name: 'webhook',
	notify: async (alert) => {
		platformSent.push(alert);
	},
};
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.9.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: store,
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
		notifiers: [platform],
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'viewer' });

/** Fake network: the probe answers from `answer`, org webhooks land in `posted`. */
let answer: (url: string) => Response | Promise<Response> = () => new Response('hello world', { status: 200 });
const posted: Array<{ url: string; body: string }> = [];
const seams = {
	resolveHost: async (host: string) => (host.endsWith('.private.test') ? ['10.0.0.5'] : ['93.184.216.34']),
	fetch: async (url: string, init: RequestInit) => {
		if (init.method === 'POST' && String(init.body ?? '').length > 0) {
			posted.push({ url, body: String(init.body) });
			return new Response('ok', { status: 200 });
		}
		return answer(url);
	},
};
core.alerts.uptime.seams = seams;
core.alerts.orgChannels.seams = seams;

afterAll(() => {
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	platformSent.length = 0;
	posted.length = 0;
	answer = () => new Response('hello world', { status: 200 });
});

const uptimeRule = (overrides: Partial<AlertRuleInput> = {}): AlertRuleInput => ({
	...alertRuleTemplate('uptime')!.rule,
	name: 'Shop uptime',
	uptime: { url: 'https://shop.example.com/health', method: 'GET', expectedStatus: [], bodyContains: 'hello', timeoutSeconds: 5, locations: ['control'] },
	forSeconds: 0,
	...overrides,
});

async function tick(ms = 60_000) {
	clock += ms;
	return core.alerts.evaluateDue();
}

describe('recurring silences (D420)', () => {
	const nightly = { schedule: '0 2 * * *', durationMinutes: 60, timeZone: 'UTC' };

	test('an occurrence covers [fire, fire + duration)', () => {
		expect(recurringSilenceActive(nightly, Date.parse('2026-12-14T02:30:00Z'))).toEqual({
			startsAt: Date.parse('2026-12-14T02:00:00Z'),
			endsAt: Date.parse('2026-12-14T03:00:00Z'),
		});
		expect(recurringSilenceActive(nightly, Date.parse('2026-12-14T03:00:00Z'))).toBeNull();
		expect(recurringSilenceActive(nightly, Date.parse('2026-12-14T01:59:00Z'))).toBeNull();
		expect(recurringSilenceNext(nightly, Date.parse('2026-12-14T03:00:00Z'))?.startsAt).toBe(Date.parse('2026-12-15T02:00:00Z'));
	});

	test('time zones move the window', () => {
		const london = { schedule: '0 2 * * *', durationMinutes: 30, timeZone: 'America/New_York' };
		// 02:00 in New York is 07:00 UTC in December.
		expect(recurringSilenceActive(london, Date.parse('2026-12-14T07:10:00Z'))).not.toBeNull();
		expect(recurringSilenceActive(london, Date.parse('2026-12-14T02:10:00Z'))).toBeNull();
	});

	test('a window is listed with its next occurrence and mutes only during it', async () => {
		const rule = core.alerts.createRule(owner, uptimeRule({ name: 'Windowed' }));
		const silence = core.alerts.createSilence(owner, { ruleId: rule.id, recurrence: { schedule: '0 11 * * *', durationMinutes: 30, timeZone: 'UTC' }, comment: 'deploys' });
		expect(silence.status).toBe('pending');
		expect(silence.nextStartsAt).toBe('2026-12-14T11:00:00.000Z');
		expect(silence.recurrence?.schedule).toBe('0 11 * * *');
		expect(() => core.alerts.createSilence(owner, { recurrence: { schedule: '0 * * * *', durationMinutes: 90, timeZone: 'UTC' } })).toThrow(/next one starts/);

		answer = () => new Response('down', { status: 503 });
		clock = Date.parse('2026-12-14T11:05:00Z');
		await core.alerts.evaluateDue();
		const during = core.alerts.getRule(owner, rule.id);
		expect(during.instances[0]?.state).toBe('firing');
		expect(during.instances[0]?.silencedBy).toBe(silence.id);
		expect(platformSent.filter((alert) => alert.key === `alert_rule:${rule.id}`)).toHaveLength(0);
		expect(core.alerts.listSilences(owner).find((item) => item.id === silence.id)?.status).toBe('active');

		// After the occurrence ends, the still-firing series notifies.
		clock = Date.parse('2026-12-14T11:31:00Z');
		await core.alerts.evaluateDue();
		expect(platformSent.filter((alert) => alert.key === `alert_rule:${rule.id}`)).toHaveLength(1);
		core.alerts.deleteRule(owner, rule.id);
	});
});

describe('uptime checks (D423)', () => {
	test('save-time checks refuse private destinations', () => {
		expect(egressProblem('http://localhost:3000/')).toMatch(/private name/);
		expect(egressProblem('https://10.1.2.3/')).toMatch(/private address/);
		expect(egressProblem('https://user:pw@example.com/')).toMatch(/credentials/);
		expect(() => core.alerts.createRule(owner, uptimeRule({ uptime: { url: 'http://127.0.0.1/', locations: ['control'] } }))).toThrow(/private/);
		expect(() => core.alerts.createRule(owner, uptimeRule({ uptime: { url: 'https://example.com/', locations: ['node:nope'] } }))).toThrow(/does not exist/);
	});

	test('fires, records results and resolves without telemetry', async () => {
		const rule = core.alerts.createRule(owner, uptimeRule());
		await tick();
		expect(core.alerts.getRule(owner, rule.id).instances[0]).toMatchObject({ state: 'normal', labels: { location: 'control' }, value: 1 });

		answer = () => new Response('maintenance', { status: 200 });
		await tick();
		const firing = core.alerts.getRule(owner, rule.id);
		expect(firing.instances[0]?.state).toBe('firing');
		const sent = platformSent.find((alert) => alert.key === `alert_rule:${rule.id}`);
		expect(sent?.detail).toContain('does not contain "hello"');
		expect(sent?.title).toContain('Control plane');

		answer = () => new Response('hello again', { status: 200 });
		await tick();
		expect(core.alerts.getRule(owner, rule.id).instances[0]?.state).toBe('normal');
		expect(platformSent.some((alert) => alert.status === 'resolved' && alert.key === `alert_rule:${rule.id}`)).toBe(true);

		const report = core.alerts.uptimeReport(owner, rule.id, 24);
		expect(report.points).toHaveLength(3);
		expect(report.uptime.day).toBeCloseTo(2 / 3);
		expect(report.days.at(-1)).toMatchObject({ total: 3, up: 2 });
		expect(report.locations[0]).toMatchObject({ location: 'control', label: 'Control plane', lastOk: true });
		core.alerts.deleteRule(owner, rule.id);
	});

	test('a window over the point cap keeps the newest points, not the oldest', () => {
		const rule = core.alerts.createRule(owner, uptimeRule());
		const now = clock;
		const insert = opened.sqlite.query('INSERT INTO check_results (rule_id, location, at, ok, status, latency_ms, error) VALUES (?, ?, ?, 1, 200, 10, NULL)');
		opened.sqlite.transaction(() => {
			for (let i = 0; i < 20_005; i += 1) insert.run(rule.id, 'control', now - i * 60_000);
		})();
		const report = core.alerts.uptimeReport(owner, rule.id, 336);
		expect(report.points).toHaveLength(20_000);
		expect(report.points.at(-1)?.at).toBe(new Date(now).toISOString());
		expect(report.points[0]?.at).toBe(new Date(now - 19_999 * 60_000).toISOString());
		const times = report.points.map((point) => Date.parse(point.at));
		expect(times).toEqual([...times].sort((a, b) => a - b));
		core.alerts.deleteRule(owner, rule.id);
	});

	test('a host resolving to a private address fails the probe', async () => {
		const rule = core.alerts.createRule(owner, uptimeRule({ name: 'Rebinding', uptime: { url: 'https://evil.private.test/', locations: ['control'] } }));
		await tick();
		const report = core.alerts.uptimeReport(owner, rule.id);
		expect(report.points[0]).toMatchObject({ ok: false });
		expect(report.points[0]?.error).toMatch(/private address/);
		core.alerts.deleteRule(owner, rule.id);
	});

	test('agents receive checks placed on their node and their results become series', async () => {
		opened.sqlite.run(
			"INSERT INTO nodes (id, name, mode, status, token_hash, created_at, updated_at, capabilities_json) VALUES ('node_a', 'edge-a', 'edge', 'online', 'x', 0, 0, ?)",
			[JSON.stringify(['uptime-probe'])],
		);
		opened.sqlite.run("INSERT INTO nodes (id, name, mode, status, token_hash, created_at, updated_at, capabilities_json) VALUES ('node_old', 'old', 'worker', 'online', 'y', 0, 0, '[]')");
		expect(core.alerts.uptimeLocations(owner).find((option) => option.location === 'node:node_old')?.available).toBe(false);
		expect(() => core.alerts.createRule(owner, uptimeRule({ uptime: { url: 'https://example.com/', locations: ['node:node_old'] } }))).toThrow(/does not run uptime probes/);

		const rule = core.alerts.createRule(owner, uptimeRule({ name: 'From node', uptime: { url: 'https://example.com/', locations: ['node:node_a'] }, noData: 'nodata' }));
		expect(core.alerts.uptime.agentChecks('node_a')).toEqual([
			{ ruleId: rule.id, url: 'https://example.com/', method: 'GET', expectedStatus: [], bodyContains: '', timeoutSeconds: 10, intervalSeconds: 60 },
		]);
		expect(core.alerts.uptime.agentChecks('node_old')).toEqual([]);

		await tick();
		expect(core.alerts.getRule(owner, rule.id).instances[0]?.state).toBe('nodata');

		const accepted = core.alerts.uptime.agentResults('node_a', {
			results: [
				{ ruleId: rule.id, at: clock, ok: false, status: 500, latencyMs: 40, error: 'HTTP 500' },
				{ ruleId: 'alr_other', at: clock, ok: true, status: 200, latencyMs: 1, error: null },
			],
		});
		expect(accepted).toEqual({ accepted: 1 });
		await tick();
		const view = core.alerts.getRule(owner, rule.id);
		expect(view.instances[0]).toMatchObject({ state: 'firing', labels: { location: 'node:node_a' }, labelNames: { location: 'node edge-a' } });
		core.alerts.deleteRule(owner, rule.id);
	});
});

describe('org notification channels (D422)', () => {
	test('configs are sealed, targets masked and secrets never returned', async () => {
		const channel = await core.alerts.orgChannels.create(owner, { name: 'Ops Slack', config: { kind: 'slack', url: 'https://hooks.slack.com/services/T000/B000/SECRETabcd' } });
		expect(channel.ref).toBe(`org:${channel.id}`);
		expect(channel.target).toBe('hooks.slack.com/…abcd');
		const stored = opened.sqlite.query<{ config_sealed: string }, [string]>('SELECT config_sealed FROM alert_channels WHERE id = ?').get(channel.id)!;
		expect(stored.config_sealed).not.toContain('hooks.slack.com');
		expect(JSON.stringify(core.alerts.orgChannels.list(owner))).not.toContain('SECRET');
		await expect(core.alerts.orgChannels.create(viewer, { name: 'x', config: { kind: 'slack', url: 'https://hooks.slack.com/x' } })).rejects.toThrow();
		await expect(core.alerts.orgChannels.create(owner, { name: 'Private', config: { kind: 'webhook', url: 'https://hooks.private.test/x' } })).rejects.toThrow(/private address/);
		core.alerts.orgChannels.delete(owner, channel.id);
		expect(channelTarget({ kind: 'email', to: ['alice@example.com'] })).toBe('a…@example.com');
	});

	test('rules prefer the org’s channels and fall back to the platform’s', async () => {
		const rule = core.alerts.createRule(owner, uptimeRule({ name: 'Routing' }));
		await core.alerts.test(owner, rule.id);
		expect(platformSent).toHaveLength(1);

		const hook = await core.alerts.orgChannels.create(owner, { name: 'Team hook', config: { kind: 'webhook', url: 'https://hooks.example.com/yoal', secret: 's3cret' } });
		platformSent.length = 0;
		const delivery = await core.alerts.test(owner, rule.id);
		expect(platformSent).toHaveLength(0);
		expect(posted).toHaveLength(1);
		expect(posted[0]?.url).toBe('https://93.184.216.34/yoal');
		expect(JSON.parse(posted[0]!.body)).toMatchObject({ title: 'Yoal: Test: Routing' });
		expect(delivery[hook.ref]).toBe('ok');
		expect(core.alerts.orgChannels.list(owner).channels[0]?.lastResult).toBe('ok');

		// A rule that names the platform channel gets only that one.
		const pinned = core.alerts.updateRule(owner, rule.id, { channels: ['webhook'], version: core.alerts.getRule(owner, rule.id).version });
		posted.length = 0;
		await core.alerts.test(owner, pinned.id);
		expect(platformSent).toHaveLength(1);
		expect(posted).toHaveLength(0);

		const overview = await core.alerts.overview(owner);
		expect(overview.channels.map((channel) => channel.name)).toEqual([hook.ref, 'webhook']);
		core.alerts.orgChannels.delete(owner, hook.id);
		core.alerts.deleteRule(owner, rule.id);
	});
});

describe('recommended alerts (D421)', () => {
	test('offered after the first production deploy, created only on request', async () => {
		await core.projects.create(owner, { name: 'Shop', slug: 'shop', runtime: 'static', placement: 'edge', productionAccess: 'public', previewAccess: 'platform' });
		expect(core.alerts.recommendations(owner)).toEqual([]);
		await core.deploy.deployFiles(owner, { project: 'shop', files: [{ path: 'index.html', content: '<h1>hi</h1>', encoding: 'utf8' }], promote: true });
		const offers = core.alerts.recommendations(owner);
		expect(offers).toHaveLength(1);
		expect(offers[0]?.rules.map((rule) => rule.template)).toEqual(['high_error_rate', 'slow_responses', 'traffic_stopped']);
		expect(core.alerts.recommendations(viewer)).toEqual([]);
		expect(core.alerts.listRules(owner).filter((rule) => rule.name.startsWith('Shop:'))).toHaveLength(0);

		const created = core.alerts.enableRecommended(owner, 'shop');
		expect(created.map((rule) => rule.name)).toEqual(['Shop: High error rate', 'Shop: Slow responses', 'Shop: Traffic stopped']);
		const stopped = created[2]!;
		expect(stopped.noData).toBe('alerting');
		expect(stopped.query.mode === 'builder' && stopped.query.builder.filters).toEqual([{ field: 'project_id', op: 'eq', value: offers[0]!.projectId }]);
		expect(core.alerts.recommendations(owner)).toEqual([]);
		for (const rule of created) core.alerts.deleteRule(owner, rule.id);
	});

	test('the rules are scoped to the project', () => {
		const rules = recommendedProjectRules({ id: 'prj_1', name: 'Blog' });
		for (const { rule } of rules) expect(rule.query.mode === 'builder' && rule.query.builder.filters?.at(-1)).toEqual({ field: 'project_id', op: 'eq', value: 'prj_1' });
	});
});

describe('status pages (D425)', () => {
	test('render to a static release, republish only on change', async () => {
		answer = () => new Response('hello', { status: 200 });
		const rule = core.alerts.createRule(owner, uptimeRule({ name: 'API uptime' }));
		await tick();
		const page = await core.alerts.statusPages.create(owner, {
			slug: 'acme',
			title: 'Acme status',
			components: [
				{ name: 'API', source: { kind: 'uptime', ruleId: rule.id } },
				{ name: 'Shop', source: { kind: 'project', projectId: 'shop' } },
			],
		});
		expect(page.projectSlug).toBe('status-acme');
		expect(page.publishError).toBeNull();
		expect(page.publishedAt).not.toBeNull();
		expect(page.components[0]).toMatchObject({ name: 'API', state: 'operational' });
		expect(page.components[0]?.days).toHaveLength(90);
		const project = core.projects.requireRow(owner, 'status-acme');
		expect(project.productionDeploymentId).not.toBeNull();
		const first = project.productionDeploymentId;

		// Nothing changed: no new release.
		expect(await core.alerts.statusPages.publish('org_1', page.id)).toBe(false);

		answer = () => new Response('nope', { status: 502 });
		await tick();
		const after = core.alerts.statusPages.get(owner, 'acme');
		expect(after.overall).toBe('outage');
		expect(after.incidents[0]?.component).toBe('API');
		expect(core.projects.requireRow(owner, 'status-acme').productionDeploymentId).not.toBe(first);
		// Status pages are not offered recommended alerts.
		expect(core.alerts.recommendations(owner).some((offer) => offer.projectSlug === 'status-acme')).toBe(false);

		await expect(core.alerts.statusPages.create(owner, { slug: 'bad', title: 'Bad', components: [{ name: 'x', source: { kind: 'uptime', ruleId: 'alr_nope' } }] })).rejects.toThrow(/uptime check/);
		core.alerts.statusPages.delete(owner, 'acme');
		core.alerts.deleteRule(owner, rule.id);
	});

	test('component sources list uptime rules and projects, not status page projects', async () => {
		const rule = core.alerts.createRule(owner, uptimeRule({ name: 'Docs uptime' }));
		const metric = core.alerts.createRule(owner, { ...alertRuleTemplate('site_down')!.rule, name: 'Not uptime' });
		await core.alerts.statusPages.create(owner, { slug: 'sources', title: 'Sources' });
		const sources = core.alerts.statusPages.sources(owner);
		expect(sources.uptime.map((item) => item.id)).toContain(rule.id);
		expect(sources.uptime.map((item) => item.id)).not.toContain(metric.id);
		expect(sources.projects.some((project) => project.slug === 'status-sources')).toBe(false);
		expect(core.alerts.statusPages.sources(viewer).uptime.map((item) => item.id)).toContain(rule.id);
		core.alerts.statusPages.delete(owner, 'sources');
		core.alerts.deleteRule(owner, rule.id);
		core.alerts.deleteRule(owner, metric.id);
	});

	test('the page escapes text and shows 90 bars per component', () => {
		const html = renderStatusPage(
			{
				title: '<Acme>',
				description: '',
				overall: 'degraded',
				incidents: [],
				components: [
					{
						name: 'API & web',
						description: '',
						source: { kind: 'uptime', ruleId: 'alr_1' },
						state: 'degraded',
						uptime90: 0.995,
						days: Array.from({ length: 90 }, (_, index) => ({ day: `d${index}`, uptime: index === 89 ? 0.9 : 1 })),
					},
				],
			},
			Date.parse('2026-12-14T10:00:00Z'),
		);
		expect(html).toContain('&lt;Acme&gt;');
		expect(html).toContain('API &amp; web');
		expect(html.match(/class="bar /g)).toHaveLength(90);
		expect(html).toContain('bar down');
		expect(html).toContain('Some systems are degraded');
		expect(html).not.toContain('<script');
	});
});
