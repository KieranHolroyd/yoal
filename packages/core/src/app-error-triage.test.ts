import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { errorIssueAlertQuery } from '@yoal/contracts';
import { createDb } from '@yoal/db';
import { buildPrincipal } from './orgs.ts';
import { createCore, type Core } from './index.ts';
import { LocalObjectStore } from './object-store.ts';
import { hourShare } from './observability-sqlite.ts';

/** App error triage: assignee and release links (D434), `error_issue_count` alerts (D435). */
const HOUR = 3_600_000;
let clock = Date.UTC(2026, 11, 15, 12, 30);
const dir = mkdtempSync(join(tmpdir(), 'yoal-error-triage-'));
const opened = createDb({ path: ':memory:' });
const core: Core = createCore({
	db: opened.db,
	sqlite: opened.sqlite,
	version: '0.1.0',
	config: {
		dataDir: dir,
		platformOrigin: 'https://control.test',
		contentDomain: 'sites.test',
		objectStore: new LocalObjectStore(join(dir, 'objects'), 'https://control.test', 'object-secret-123'),
		masterKey: new Uint8Array(32).fill(7),
		siteCookieSecret: 'site-cookie-secret-123',
		objectStoreSecret: 'object-secret-123',
		desiredAgentVersion: '0.1.0',
		now: () => clock,
	},
});
const owner = buildPrincipal({ kind: 'user', userId: 'user_1', orgId: 'org_1', role: 'owner' });
const viewer = buildPrincipal({ kind: 'user', userId: 'user_3', orgId: 'org_1', role: 'viewer', platformAdmin: false });
const run = (sql: string, args: Array<string | number | null> = []) => opened.sqlite.run(sql, args);
const thisHour = Math.floor(clock / HOUR) * HOUR;

let projectId = '';
let projectSlug = '';

beforeAll(async () => {
	// Better Auth's tables are not part of the core schema.
	opened.sqlite.exec(`
		CREATE TABLE IF NOT EXISTS user (id TEXT PRIMARY KEY, name TEXT, email TEXT);
		CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, organizationId TEXT, userId TEXT, role TEXT, createdAt TEXT);
	`);
	for (const [id, name] of [
		['user_1', 'Ada'],
		['user_2', 'Grace'],
		['user_3', 'Linus'],
	] as const) {
		run(`INSERT INTO "user" (id, name, email) VALUES (?, ?, ?)`, [id, name, `${id}@test`]);
		run('INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)', [`m_${id}`, 'org_1', id, id === 'user_3' ? 'viewer' : 'owner', 'x']);
	}
	const created = await core.projects.create(owner, {
		name: 'shop',
		slug: 'shop',
		runtime: 'static',
		placement: 'edge',
		productionAccess: 'public',
		previewAccess: 'platform',
	});
	projectSlug = created.slug;
	projectId = core.projects.requireRow(owner, created.slug).id;
	core.appErrors.createProjectTarget(owner, core.projects.requireRow(owner, created.slug));
	const issue = (id: string, firstSeen: number, release: string | null, regressedAt: number | null = null) =>
		run(
			`INSERT INTO app_error_issues (id, project_id, fingerprint, platform, environment, name, message, level, status, event_count, first_seen_at, last_seen_at, first_release, last_release, regressed_at)
			VALUES (?, ?, ?, 'node', 'production', 'TypeError', 'x is undefined', 'error', 'unresolved', 10, ?, ?, ?, ?, ?)`,
			[id, projectId, id, firstSeen, clock, release, release, regressedAt],
		);
	issue('iss_hot', thisHour - 3 * HOUR, 'dep_live');
	issue('iss_cold', thisHour - 3 * HOUR, 'abcdef1');
	issue('iss_back', thisHour - 30 * HOUR, null, clock - 2 * 60_000);
	run('INSERT INTO app_error_hourly (issue_id, hour, count) VALUES (?, ?, ?)', ['iss_hot', thisHour, 300]);
	run('INSERT INTO app_error_hourly (issue_id, hour, count) VALUES (?, ?, ?)', ['iss_cold', thisHour - 2 * HOUR, 300]);
	run('INSERT INTO app_error_hourly (issue_id, hour, count) VALUES (?, ?, ?)', ['iss_cold', thisHour, 1]);
});

afterAll(() => {
	core.logExplorer.tailBus.closeAll();
	opened.sqlite.close();
	rmSync(dir, { recursive: true, force: true });
});

describe('assignee (D434)', () => {
	test('assigning notifies the assignee and the list filters by "assigned to me"', () => {
		const issue = core.appErrors.orgAssign(owner, 'iss_hot', { assigneeId: 'user_2' });
		expect(issue.assigneeId).toBe('user_2');
		const grace = buildPrincipal({ kind: 'user', userId: 'user_2', orgId: 'org_1', role: 'owner' });
		expect(core.appErrors.orgList(grace, { assigned: 'me', status: 'all' }).issues.map((item) => item.id)).toEqual(['iss_hot']);
		expect(core.appErrors.orgList(owner, { assigned: 'me', status: 'all' }).issues).toEqual([]);
		expect(core.appErrors.orgList(owner, { assigned: 'unassigned', status: 'all' }).issues.map((item) => item.id).sort()).toEqual(['iss_back', 'iss_cold']);
		const notes = opened.sqlite
			.query<{ topic: string; audience_id: string; href: string }, []>("SELECT topic, audience_id, href FROM notifications WHERE topic = 'error.assigned'")
			.all();
		expect(notes).toEqual([{ topic: 'error.assigned', audience_id: 'user_2', href: '/errors?issue=iss_hot' }]);
		expect(core.audit.list({ orgId: 'org_1', action: 'app_errors.assign' })).toHaveLength(1);
	});

	test('assigning yourself does not notify; clearing works; outsiders and viewers are refused', () => {
		core.appErrors.orgAssign(owner, 'iss_cold', { assigneeId: 'user_1' });
		expect(opened.sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM notifications WHERE topic = 'error.assigned'").get()!.n).toBe(1);
		expect(core.appErrors.orgAssign(owner, 'iss_cold', { assigneeId: null }).assigneeId).toBeNull();
		expect(() => core.appErrors.orgAssign(owner, 'iss_cold', { assigneeId: 'user_99' })).toThrow(/member of this organisation/);
		expect(() => core.appErrors.orgAssign(viewer, 'iss_cold', { assigneeId: 'user_1' })).toThrow();
	});

	test('the detail lists assignees only for people who can change the issue', () => {
		expect(core.appErrors.orgGet(owner, 'iss_hot').assignees!.map((member) => member.userId).sort()).toEqual(['user_1', 'user_2', 'user_3']);
		expect(core.appErrors.orgGet(viewer, 'iss_hot').assignees).toEqual([]);
	});
});

describe('release links (D434)', () => {
	test('a deployment id, a short id or a commit SHA prefix links to the deployment', () => {
		const insertDeployment = (id: string, shortId: string) =>
			run(
				`INSERT INTO deployments (id, org_id, project_id, release_id, config_snapshot_id, short_id, runtime, status, preview_host, created_by, created_at)
				 VALUES (?, 'org_1', ?, 'rel_1', 'cfg_1', ?, 'static', 'active', ?, 'user_1', ?)`,
				[id, projectId, shortId, `${shortId}.sites.test`, clock],
			);
		insertDeployment('dep_live', 'shortlive1');
		insertDeployment('dep_old', 'shortold01');
		run(
			`INSERT INTO builds (id, org_id, project_id, git_source_id, status, ref, commit_sha, deployment_id, created_by, created_at)
			 VALUES ('bld_1', 'org_1', ?, 'src_1', 'succeeded', 'main', 'abcdef1234567890', 'dep_old', 'user_1', ?)`,
			[projectId, clock],
		);
		const detail = core.appErrors.orgGet(owner, 'iss_hot');
		expect(detail.releaseLinks!.last).toMatchObject({ deploymentId: 'dep_live', href: `/projects/${projectSlug}/deployments/dep_live` });
		const target = { kind: 'project' as const, project_id: projectId };
		expect(core.appErrors.releaseLink(target, 'shortlive1')!.deploymentId).toBe('dep_live');
		expect(core.appErrors.orgGet(owner, 'iss_cold').releaseLinks!.first!.deploymentId).toBe('dep_old');
		expect(core.appErrors.releaseLink(target, 'v1.2.3')).toBeNull();
		expect(core.appErrors.releaseLink({ kind: 'standalone', project_id: 'ext_x' }, 'dep_live')).toBeNull();
	});
});

describe('error_issue_count alerts (D435)', () => {
	test('hourShare prorates complete hours and the hour in progress', () => {
		expect(hourShare(0, 0, HOUR, 10 * HOUR)).toBe(1);
		expect(hourShare(0, HOUR / 2, HOUR, 10 * HOUR)).toBe(0.5);
		// The current hour, 30 minutes in: a 15-minute window holds half of its events.
		expect(hourShare(0, 15 * 60_000, 30 * 60_000, 30 * 60_000)).toBe(0.5);
		expect(hourShare(0, 2 * HOUR, 3 * HOUR, 10 * HOUR)).toBe(0);
	});

	test('a spike rule has one series per issue with events in the window, linking to the issue', async () => {
		const preview = await core.alerts.preview(owner, {
			rule: {
				name: 'Error spike',
				kind: 'error_issue_count',
				errorIssue: { mode: 'spike' },
				query: errorIssueAlertQuery('spike'),
				condition: { op: 'gt', threshold: 50 },
				windowSeconds: 900,
			},
		});
		// 300 events so far in a half-elapsed hour: the 15-minute window holds about 150.
		const byIssue = Object.fromEntries(preview.series.map((series) => [series.labels.issue_id, series]));
		expect(byIssue.iss_hot!.value).toBe(150);
		expect(byIssue.iss_hot!.met).toBe(true);
		expect(byIssue.iss_cold!.value).toBe(0.5);
		expect(byIssue.iss_cold!.met).toBe(false);
		expect(byIssue.iss_back).toBeUndefined();
	});

	test('a regression rule fires for issues that regressed in the window, without ClickHouse', async () => {
		const rule = core.alerts.createRule(owner, {
			name: 'Regressions',
			kind: 'error_issue_count',
			errorIssue: { mode: 'regression' },
			query: errorIssueAlertQuery('regression'),
			condition: { op: 'gte', threshold: 1 },
			windowSeconds: 600,
			forSeconds: 0,
		});
		const report = await core.alerts.evaluateDue();
		expect(report.skipped).toBeUndefined();
		expect(report.evaluated).toBe(1);
		const view = core.alerts.getRule(owner, rule.id);
		expect(view.instances.map((instance) => [instance.labels.issue_id, instance.state])).toEqual([['iss_back', 'firing']]);
	});

	test('rule problems are reported against the right field', () => {
		expect(() =>
			core.alerts.createRule(owner, {
				name: 'Bad',
				kind: 'error_issue_count',
				errorIssue: { mode: 'regression' },
				query: errorIssueAlertQuery('regression'),
				condition: { op: 'lt', threshold: 1 },
			}),
		).toThrow(/regresses/);
		expect(() =>
			core.alerts.createRule(owner, {
				name: 'Bad',
				kind: 'error_issue_count',
				query: errorIssueAlertQuery('regression'),
				condition: { op: 'gt', threshold: 1 },
			}),
		).toThrow(/measures events/);
	});
});
