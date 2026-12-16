import { createHash } from 'node:crypto';
import {
	alertRuleInputSchema,
	isUptimeAlertKind,
	statusPageCreateSchema,
	statusPageUpdateSchema,
	type AlertRuleSpec,
	type AlertSeverity,
	type InlineFile,
	type Principal,
	type StatusComponent,
	type StatusComponentState,
	type StatusComponentView,
	type StatusIncident,
	type StatusPageCreateInput,
	type StatusPageUpdateInput,
	type StatusPageView,
	type StatusPageVisibility,
} from '@yoal/contracts';
import type { CoreContext } from './context.ts';
import { ConflictError, CoreError, NotFoundError, ValidationError } from './errors.ts';
import { buildSystemPrincipal } from './iam/system.ts';
import type { ProjectRow } from './projects.ts';
import type { UptimeService } from './uptime.ts';
import { newId, parseJson } from './util.ts';

/**
 * Public status pages (docs/ALERTS.md §12, D425–D426).
 *
 * An org defines a page: a slug, a title, a visibility and components, each mapped to an uptime
 * check or a project. The service renders the page to static HTML (plus `status.json`) and deploys
 * it as a release of a static project it creates for the page (`status-<slug>`), so Caddy serves it
 * from the edge like any site and it stays up while the control plane is down. The project is an
 * ordinary one, so a custom domain is added through the project's Domains tab.
 *
 * The rendered model is hashed; the alert loop calls `publishDue` after evaluations and a page is
 * republished only when its hash changes (a component changed state, an incident opened or closed,
 * or a new day moved the bars).
 */

const DAY_MS = 86_400_000;
const BAR_DAYS = 90;
/** How often every page is re-rendered even without a state change (the bars move daily). */
const FULL_SWEEP_MS = 10 * 60_000;

interface PageRow {
	id: string;
	org_id: string;
	slug: string;
	title: string;
	description: string;
	visibility: string;
	components_json: string;
	project_id: string | null;
	published_hash: string | null;
	published_at: number | null;
	publish_error: string | null;
	created_by: string | null;
	created_at: number;
	updated_at: number;
}

interface RuleRow {
	id: string;
	org_id: string;
	name: string;
	spec_json: string;
	enabled: number;
}

interface InstanceRow {
	rule_id: string;
	labels_json: string;
	state: string;
	active_since: number | null;
	state_since: number;
}

interface Model {
	title: string;
	description: string;
	overall: StatusComponentState;
	components: StatusComponentView[];
	incidents: StatusIncident[];
}

const STATE_RANK: Record<StatusComponentState, number> = { operational: 0, unknown: 1, degraded: 2, outage: 3 };
const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

export const dayKey = (at: number): string => new Date(at).toISOString().slice(0, 10);

function escapeHtml(text: string): string {
	return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

const STATE_TEXT: Record<StatusComponentState, string> = {
	operational: 'Operational',
	degraded: 'Degraded',
	outage: 'Outage',
	unknown: 'No data',
};

const OVERALL_TEXT: Record<StatusComponentState, string> = {
	operational: 'All systems operational',
	degraded: 'Some systems are degraded',
	outage: 'Some systems are down',
	unknown: 'Status unknown',
};

function percent(value: number | null): string {
	if (value === null) return '—';
	const pct = value * 100;
	return `${pct >= 99.995 ? '100' : pct.toFixed(pct >= 99 ? 2 : 1)}%`;
}

function barClass(uptime: number | null): string {
	if (uptime === null) return 'none';
	if (uptime >= 0.999) return 'ok';
	if (uptime >= 0.99) return 'minor';
	if (uptime >= 0.95) return 'major';
	return 'down';
}

/** The static page: no scripts, inline CSS, light and dark. */
export function renderStatusPage(model: Model, updatedAt: number): string {
	const updated = new Date(updatedAt).toISOString().replace('T', ' ').slice(0, 16);
	const components = model.components
		.map((component) => {
			const bars = component.days
				.map((day) => `<span class="bar ${barClass(day.uptime)}" title="${day.day}: ${day.uptime === null ? 'no data' : percent(day.uptime)}"></span>`)
				.join('');
			return `<li class="component">
<div class="row"><div><h3>${escapeHtml(component.name)}</h3>${component.description ? `<p class="muted">${escapeHtml(component.description)}</p>` : ''}</div><span class="state ${component.state}">${STATE_TEXT[component.state]}</span></div>
<div class="bars" role="img" aria-label="${escapeHtml(component.name)}: ${percent(component.uptime90)} uptime over ${BAR_DAYS} days">${bars}</div>
<div class="row muted small"><span>${BAR_DAYS} days ago</span><span>${percent(component.uptime90)} uptime</span><span>Today</span></div>
</li>`;
		})
		.join('\n');
	const incidents = model.incidents.length
		? `<section><h2>Open incidents</h2><ul class="incidents">${model.incidents
				.map(
					(incident) =>
						`<li class="incident ${incident.severity}"><strong>${escapeHtml(incident.component)}</strong>: ${escapeHtml(incident.title)}<span class="muted small"> · since ${escapeHtml(incident.since.replace('T', ' ').slice(0, 16))} UTC</span></li>`,
				)
				.join('')}</ul></section>`
		: '';
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(model.title)}</title>
<meta name="description" content="${escapeHtml(model.description || `Current status of ${model.title}`)}">
<style>
:root{--bg:#fff;--fg:#111827;--muted:#6b7280;--card:#f9fafb;--border:#e5e7eb;--ok:#16a34a;--minor:#84cc16;--major:#f59e0b;--down:#dc2626;--none:#d1d5db}
@media (prefers-color-scheme:dark){:root{--bg:#0b0f17;--fg:#e5e7eb;--muted:#9ca3af;--card:#111827;--border:#1f2937;--none:#374151}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px}h1{font-size:28px;margin:0 0 4px}h2{font-size:16px;margin:32px 0 12px}h3{font-size:15px;margin:0}
.muted{color:var(--muted)}.small{font-size:12px}p{margin:0}
.banner{margin:24px 0;padding:16px 20px;border-radius:12px;font-weight:600;color:#fff}.banner.operational{background:var(--ok)}.banner.degraded{background:var(--major)}.banner.outage{background:var(--down)}.banner.unknown{background:var(--muted)}
ul{list-style:none;margin:0;padding:0}.component{padding:16px;border:1px solid var(--border);border-radius:12px;background:var(--card);margin-bottom:12px}
.row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}.state{font-size:13px;font-weight:600;white-space:nowrap}
.state.operational{color:var(--ok)}.state.degraded{color:var(--major)}.state.outage{color:var(--down)}.state.unknown{color:var(--muted)}
.bars{display:flex;gap:2px;height:32px;margin:12px 0 4px}.bar{flex:1;border-radius:2px;background:var(--none)}.bar.ok{background:var(--ok)}.bar.minor{background:var(--minor)}.bar.major{background:var(--major)}.bar.down{background:var(--down)}
.incident{padding:12px 16px;border-left:4px solid var(--major);background:var(--card);border-radius:8px;margin-bottom:8px}.incident.critical{border-color:var(--down)}.incident.info{border-color:var(--muted)}
footer{margin-top:40px;font-size:12px;color:var(--muted)}
@media (max-width:480px){.bars{gap:1px}}
</style>
</head>
<body>
<main>
<header><h1>${escapeHtml(model.title)}</h1>${model.description ? `<p class="muted">${escapeHtml(model.description)}</p>` : ''}</header>
<div class="banner ${model.overall}" role="status">${OVERALL_TEXT[model.overall]}</div>
${incidents}
<section><h2>Components</h2><ul>
${components || '<li class="muted">No components yet.</li>'}
</ul></section>
<footer>Last updated ${updated} UTC. This page is a static copy, refreshed when a status changes. Machine-readable: <a href="status.json">status.json</a>.</footer>
</main>
</body>
</html>
`;
}

export class StatusPageService {
	#lastFullSweep = 0;
	readonly #dirty = new Set<string>();
	#publishing = false;

	constructor(
		private readonly ctx: CoreContext,
		private readonly uptime: UptimeService,
	) {}

	canEdit(principal: Principal): boolean {
		return this.ctx.iam.can(principal, 'alert:update', { type: 'org' });
	}

	#requireRead(principal: Principal): void {
		this.ctx.iam.require(principal, 'metrics:read', { type: 'org' });
	}

	#requireEdit(principal: Principal): void {
		this.#requireRead(principal);
		if (!this.canEdit(principal)) throw new CoreError('forbidden', 'Only org owners and admins can change status pages.', 403);
	}

	#row(principal: Principal, ref: string): PageRow {
		const row = this.ctx.sqlite
			.query<PageRow, [string, string, string]>('SELECT * FROM status_pages WHERE org_id = ? AND (id = ? OR slug = ?)')
			.get(principal.orgId, ref, ref);
		if (!row) throw new NotFoundError('Status page');
		return row;
	}

	#components(row: PageRow): StatusComponent[] {
		return parseJson<StatusComponent[]>(row.components_json, []);
	}

	/** Components must point at this org's uptime rules and projects. */
	#checkComponents(orgId: string, components: StatusComponent[]): StatusComponent[] {
		return components.map((component) => {
			if (component.source.kind === 'uptime') {
				const rule = this.ctx.sqlite.query<RuleRow, [string, string]>('SELECT id, org_id, name, spec_json, enabled FROM alert_rules WHERE id = ? AND org_id = ?').get(component.source.ruleId, orgId);
				if (!rule || !isUptimeAlertKind(this.#spec(rule)?.kind)) throw new ValidationError(`“${component.name}” must point at an uptime check of this organisation.`);
				return component;
			}
			const projectRef = component.source.projectId;
			const project = this.ctx.sqlite
				.query<{ id: string }, [string, string, string]>('SELECT id FROM projects WHERE org_id = ? AND (id = ? OR slug = ?) AND deleted_at IS NULL')
				.get(orgId, projectRef, projectRef);
			if (!project) throw new ValidationError(`“${component.name}” must point at a project of this organisation.`);
			return { ...component, source: { kind: 'project', projectId: project.id } };
		});
	}

	#spec(row: RuleRow): AlertRuleSpec | null {
		const parsed = alertRuleInputSchema.safeParse({ ...parseJson<Record<string, unknown>>(row.spec_json, {}), name: row.name, enabled: row.enabled === 1 });
		return parsed.success ? parsed.data : null;
	}

	// --- model ---------------------------------------------------------------------------------

	/** Rules whose series belong to a project: a `project_id` filter, or series labelled with it. */
	#projectRules(orgId: string, projectId: string): Array<{ row: RuleRow; spec: AlertRuleSpec }> {
		const rows = this.ctx.sqlite.query<RuleRow, [string]>('SELECT id, org_id, name, spec_json, enabled FROM alert_rules WHERE org_id = ? AND enabled = 1').all(orgId);
		const out: Array<{ row: RuleRow; spec: AlertRuleSpec }> = [];
		for (const row of rows) {
			const spec = this.#spec(row);
			if (!spec || isUptimeAlertKind(spec.kind)) continue;
			const filtered = spec.query.mode === 'builder' && spec.query.builder.filters.some((filter) => filter.field === 'project_id' && (filter.value === projectId || (Array.isArray(filter.value) && filter.value.includes(projectId))));
			const grouped = spec.query.mode === 'builder' && spec.query.builder.groupBy.includes('project_id');
			if (filtered || grouped) out.push({ row, spec });
		}
		return out;
	}

	#instances(ruleIds: string[]): InstanceRow[] {
		if (ruleIds.length === 0) return [];
		return this.ctx.sqlite
			.query<InstanceRow, string[]>(`SELECT rule_id, labels_json, state, active_since, state_since FROM alert_instances WHERE rule_id IN (${ruleIds.map(() => '?').join(', ')})`)
			.all(...ruleIds);
	}

	/**
	 * Daily uptime for a project from its alert history: the share of each day during which a
	 * critical rule of the project was firing (warning rules mark the day degraded, not down).
	 */
	#projectDays(projectId: string, rules: Array<{ row: RuleRow; spec: AlertRuleSpec }>, now: number): Array<{ day: string; uptime: number | null }> {
		const start = Date.parse(`${dayKey(now - (BAR_DAYS - 1) * DAY_MS)}T00:00:00Z`);
		const firstDeploy = this.ctx.sqlite
			.query<{ at: number | null }, [string]>('SELECT min(created_at) AS at FROM deployments WHERE project_id = ?')
			.get(projectId)?.at;
		const critical = rules.filter(({ spec }) => spec.severity === 'critical').map(({ row }) => row.id);
		const down: Array<[number, number]> = [];
		if (critical.length) {
			const events = this.ctx.sqlite
				.query<{ rule_id: string; fingerprint: string | null; to_state: string | null; labels_json: string; at: number }, Array<string | number>>(
					`SELECT rule_id, fingerprint, to_state, labels_json, at FROM alert_events WHERE kind = 'state' AND rule_id IN (${critical.map(() => '?').join(', ')}) AND at >= ? ORDER BY at`,
				)
				.all(...critical, start - DAY_MS);
			const open = new Map<string, number>();
			for (const event of events) {
				const labels = parseJson<Record<string, string>>(event.labels_json, {});
				if (labels.project_id && labels.project_id !== projectId) continue;
				const key = `${event.rule_id}|${event.fingerprint ?? ''}`;
				const alerting = event.to_state === 'firing' || event.to_state === 'nodata';
				if (alerting && !open.has(key)) open.set(key, event.at);
				else if (!alerting && open.has(key)) {
					down.push([open.get(key)!, event.at]);
					open.delete(key);
				}
			}
			for (const since of open.values()) down.push([since, now]);
		}
		const out: Array<{ day: string; uptime: number | null }> = [];
		for (let index = 0; index < BAR_DAYS; index++) {
			const dayStart = start + index * DAY_MS;
			const dayEnd = Math.min(dayStart + DAY_MS, now);
			if (firstDeploy === null || firstDeploy === undefined || dayEnd <= firstDeploy || dayStart > now) {
				out.push({ day: dayKey(dayStart), uptime: null });
				continue;
			}
			const from = Math.max(dayStart, firstDeploy);
			const span = dayEnd - from;
			if (span <= 0) {
				out.push({ day: dayKey(dayStart), uptime: null });
				continue;
			}
			// Merge overlapping outages within the day.
			const clipped = down
				.map(([a, b]) => [Math.max(a, from), Math.min(b, dayEnd)] as [number, number])
				.filter(([a, b]) => b > a)
				.sort((x, y) => x[0] - y[0]);
			let lost = 0;
			let cursor = from;
			for (const [a, b] of clipped) {
				const begin = Math.max(a, cursor);
				if (b > begin) {
					lost += b - begin;
					cursor = b;
				}
			}
			out.push({ day: dayKey(dayStart), uptime: Math.max(0, 1 - lost / span) });
		}
		return out;
	}

	#model(row: PageRow, now: number): Model {
		const components: StatusComponentView[] = [];
		const incidents: StatusIncident[] = [];
		for (const component of this.#components(row)) {
			if (component.source.kind === 'uptime') {
				const ruleId = component.source.ruleId;
				const rule = this.ctx.sqlite.query<RuleRow, [string, string]>('SELECT id, org_id, name, spec_json, enabled FROM alert_rules WHERE id = ? AND org_id = ?').get(ruleId, row.org_id);
				const spec = rule ? this.#spec(rule) : null;
				const instances = rule ? this.#instances([rule.id]) : [];
				const locations = spec?.uptime?.locations.length ?? 0;
				const firing = instances.filter((instance) => instance.state === 'firing');
				const measured = instances.some((instance) => instance.state !== 'nodata');
				let state: StatusComponentState = !rule || !spec?.enabled ? 'unknown' : !measured && instances.length > 0 ? 'unknown' : 'operational';
				if (firing.length > 0) state = firing.length >= locations ? 'outage' : 'degraded';
				if (state === 'operational' && rule && instances.length === 0 && !this.uptime.days(rule.id, 1, now)[0]?.total) state = 'unknown';
				const days = rule ? this.uptime.days(rule.id, BAR_DAYS, now).map((day) => ({ day: day.day, uptime: day.uptime })) : [];
				for (const instance of firing)
					incidents.push({
						component: component.name,
						title: `${component.name} is not responding${locations > 1 ? ` from ${parseJson<Record<string, string>>(instance.labels_json, {}).location === 'control' ? 'the control plane' : 'a probe location'}` : ''}`,
						severity: spec?.severity ?? 'critical',
						since: new Date(instance.active_since ?? instance.state_since).toISOString(),
					});
				components.push({ ...component, state, days, uptime90: ratio(days) });
				continue;
			}
			const projectId = component.source.projectId;
			const rules = this.#projectRules(row.org_id, projectId);
			const bySeverity = new Map(rules.map(({ row: rule, spec }) => [rule.id, { name: rule.name, severity: spec.severity }]));
			const instances = this.#instances(rules.map(({ row: rule }) => rule.id)).filter((instance) => {
				const labels = parseJson<Record<string, string>>(instance.labels_json, {});
				return !labels.project_id || labels.project_id === projectId;
			});
			let state: StatusComponentState = 'operational';
			for (const instance of instances) {
				if (instance.state !== 'firing' && instance.state !== 'nodata') continue;
				const rule = bySeverity.get(instance.rule_id);
				const severity = rule?.severity ?? 'warning';
				const next: StatusComponentState = severity === 'critical' ? 'outage' : 'degraded';
				if (STATE_RANK[next] > STATE_RANK[state]) state = next;
				incidents.push({ component: component.name, title: rule?.name ?? 'Alert firing', severity, since: new Date(instance.active_since ?? instance.state_since).toISOString() });
			}
			const days = this.#projectDays(projectId, rules, now);
			components.push({ ...component, state: rules.length === 0 ? 'unknown' : state, days, uptime90: ratio(days) });
		}
		incidents.sort((a, b) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || a.since.localeCompare(b.since));
		const overall = components.reduce<StatusComponentState>(
			(worst, component) => (component.state !== 'unknown' && STATE_RANK[component.state] > STATE_RANK[worst] ? component.state : worst),
			components.length === 0 || components.every((component) => component.state === 'unknown') ? 'unknown' : 'operational',
		);
		return { title: row.title, description: row.description, overall, components, incidents };
	}

	#view(principal: Principal, row: PageRow, now = this.ctx.now()): StatusPageView {
		const model = this.#model(row, now);
		let projectSlug: string | null = null;
		let url: string | null = null;
		if (row.project_id) {
			try {
				const project = this.ctx.projects.requireById(principal, row.project_id);
				projectSlug = project.slug;
				url = this.ctx.projects.view(project).productionUrl;
			} catch {
				// The backing project was deleted; the next publish recreates it.
			}
		}
		return {
			id: row.id,
			slug: row.slug,
			title: row.title,
			description: row.description,
			visibility: row.visibility as StatusPageVisibility,
			components: model.components,
			overall: model.overall,
			incidents: model.incidents,
			projectSlug,
			url,
			publishedAt: row.published_at === null ? null : new Date(row.published_at).toISOString(),
			publishError: row.publish_error,
			createdAt: new Date(row.created_at).toISOString(),
			updatedAt: new Date(row.updated_at).toISOString(),
			canEdit: this.canEdit(principal),
		};
	}

	// --- CRUD ----------------------------------------------------------------------------------

	list(principal: Principal): StatusPageView[] {
		this.#requireRead(principal);
		const rows = this.ctx.sqlite.query<PageRow, [string]>('SELECT * FROM status_pages WHERE org_id = ? ORDER BY title COLLATE NOCASE').all(principal.orgId);
		return rows.map((row) => this.#view(principal, row));
	}

	/**
	 * What a component can show: the org's uptime rules and its projects (not the status pages'
	 * own projects). Projects the caller cannot read are left out.
	 */
	sources(principal: Principal): { uptime: Array<{ id: string; name: string }>; projects: Array<{ id: string; slug: string; name: string }> } {
		this.#requireRead(principal);
		const uptime = this.ctx.sqlite
			.query<{ id: string; name: string }, [string]>(`SELECT id, name FROM alert_rules WHERE org_id = ? AND json_extract(spec_json, '$.kind') = 'uptime' ORDER BY name COLLATE NOCASE`)
			.all(principal.orgId);
		const projects = this.ctx.sqlite
			.query<{ id: string; slug: string; name: string }, [string]>(
				`SELECT p.id, p.slug, p.name FROM projects p WHERE p.org_id = ? AND p.deleted_at IS NULL
				AND NOT EXISTS (SELECT 1 FROM status_pages s WHERE s.project_id = p.id) ORDER BY p.name COLLATE NOCASE`,
			)
			.all(principal.orgId)
			.filter((project) => this.ctx.iam.can(principal, 'project:read', { type: 'project', id: project.id }));
		return { uptime, projects };
	}

	get(principal: Principal, ref: string): StatusPageView {
		this.#requireRead(principal);
		return this.#view(principal, this.#row(principal, ref));
	}

	async create(principal: Principal, input: StatusPageCreateInput): Promise<StatusPageView> {
		this.#requireEdit(principal);
		this.ctx.iam.require(principal, 'project:create', { type: 'org' });
		const parsed = statusPageCreateSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError('Invalid status page.', parsed.error.issues);
		const value = parsed.data;
		if (this.ctx.sqlite.query<{ id: string }, [string, string]>('SELECT id FROM status_pages WHERE org_id = ? AND slug = ?').get(principal.orgId, value.slug))
			throw new ConflictError(`A status page "${value.slug}" already exists.`);
		const components = this.#checkComponents(principal.orgId, value.components);
		const project = await this.#createProject(principal, value.slug, value.title, value.visibility);
		const id = newId('stp_');
		const now = this.ctx.now();
		this.ctx.sqlite.run(
			`INSERT INTO status_pages (id, org_id, slug, title, description, visibility, components_json, project_id, created_by, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[id, principal.orgId, value.slug, value.title, value.description, value.visibility, JSON.stringify(components), project.id, principal.userId, now, now],
		);
		this.ctx.audit.record({ principal, action: 'status_page.create', resource: 'status_page', resourceId: id, args: { slug: value.slug, project: project.slug }, result: 'ok' });
		await this.publish(principal.orgId, id, { force: true });
		return this.get(principal, id);
	}

	async update(principal: Principal, ref: string, input: StatusPageUpdateInput): Promise<StatusPageView> {
		this.#requireEdit(principal);
		const row = this.#row(principal, ref);
		const parsed = statusPageUpdateSchema.safeParse(input);
		if (!parsed.success) throw new ValidationError('Invalid status page.', parsed.error.issues);
		const patch = parsed.data;
		const components = patch.components ? this.#checkComponents(principal.orgId, patch.components) : this.#components(row);
		const visibility = patch.visibility ?? (row.visibility as StatusPageVisibility);
		if (patch.visibility && patch.visibility !== row.visibility && row.project_id) {
			const project = this.ctx.projects.requireById(principal, row.project_id);
			await this.ctx.projects.update(principal, project.slug, { productionAccess: visibility === 'public' ? 'public' : 'platform' });
		}
		this.ctx.sqlite.run('UPDATE status_pages SET title = ?, description = ?, visibility = ?, components_json = ?, updated_at = ? WHERE id = ?', [
			patch.title ?? row.title,
			patch.description ?? row.description,
			visibility,
			JSON.stringify(components),
			this.ctx.now(),
			row.id,
		]);
		this.ctx.audit.record({ principal, action: 'status_page.update', resource: 'status_page', resourceId: row.id, args: { slug: row.slug, visibility }, result: 'ok' });
		await this.publish(principal.orgId, row.id, { force: true });
		return this.get(principal, row.id);
	}

	/** Deletes the page record; its static project stays until a person deletes it (it may have a domain). */
	delete(principal: Principal, ref: string): void {
		this.#requireEdit(principal);
		const row = this.#row(principal, ref);
		this.ctx.sqlite.run('DELETE FROM status_pages WHERE id = ?', [row.id]);
		this.ctx.audit.record({ principal, action: 'status_page.delete', resource: 'status_page', resourceId: row.id, args: { slug: row.slug }, result: 'ok' });
	}

	async #createProject(principal: Principal, slug: string, title: string, visibility: StatusPageVisibility): Promise<ProjectRow> {
		const base = `status-${slug}`.slice(0, 50);
		let lastError: unknown = null;
		for (let attempt = 0; attempt < 4; attempt++) {
			const candidate = attempt === 0 ? base : `${base}-${Math.random().toString(36).slice(2, 6)}`;
			try {
				const view = await this.ctx.projects.create(principal, {
					name: `Status: ${title}`.slice(0, 100),
					slug: candidate,
					runtime: 'static',
					placement: 'edge',
					productionAccess: visibility === 'public' ? 'public' : 'platform',
					previewAccess: 'platform',
				});
				return this.ctx.projects.requireById(principal, view.id);
			} catch (error) {
				if (!(error instanceof ConflictError)) throw error;
				lastError = error;
			}
		}
		throw lastError ?? new ConflictError('Could not pick a project name for the status page.');
	}

	// --- publishing ------------------------------------------------------------------------------

	/** Note that an org's alert state changed; the next `publishDue` re-renders its pages. */
	markDirty(orgId: string): void {
		this.#dirty.add(orgId);
	}

	/** Re-render pages of orgs whose state changed, and every page every ten minutes. */
	async publishDue(now = this.ctx.now()): Promise<number> {
		if (this.#publishing) return 0;
		this.#publishing = true;
		try {
			const full = now - this.#lastFullSweep >= FULL_SWEEP_MS;
			if (full) this.#lastFullSweep = now;
			const orgs = [...this.#dirty];
			this.#dirty.clear();
			const rows = full
				? this.ctx.sqlite.query<{ id: string; org_id: string }, []>('SELECT id, org_id FROM status_pages').all()
				: orgs.length
					? this.ctx.sqlite.query<{ id: string; org_id: string }, string[]>(`SELECT id, org_id FROM status_pages WHERE org_id IN (${orgs.map(() => '?').join(', ')})`).all(...orgs)
					: [];
			let published = 0;
			for (const row of rows) if (await this.publish(row.org_id, row.id)) published++;
			return published;
		} finally {
			this.#publishing = false;
		}
	}

	/**
	 * Render a page and deploy it when its content changed (or `force`). Returns whether a release
	 * was published. Failures are stored on the page and never thrown into the alert loop.
	 */
	async publish(orgId: string, id: string, options: { force?: boolean } = {}): Promise<boolean> {
		const row = this.ctx.sqlite.query<PageRow, [string, string]>('SELECT * FROM status_pages WHERE id = ? AND org_id = ?').get(id, orgId);
		if (!row) return false;
		const now = this.ctx.now();
		const model = this.#model(row, now);
		const json = JSON.stringify({ ...model, updatedAt: new Date(now).toISOString() }, null, 2);
		const hash = createHash('sha256').update(JSON.stringify(model)).digest('hex');
		if (!options.force && hash === row.published_hash) return false;
		const principal = buildSystemPrincipal('system:status-pages', orgId);
		try {
			if (!row.project_id) throw new ConflictError('The page has no project; edit it to recreate one.');
			let project: ProjectRow;
			try {
				project = this.ctx.projects.requireById(principal, row.project_id);
			} catch {
				throw new ConflictError('The page’s project was deleted. Delete the page and create it again.');
			}
			const files: InlineFile[] = [
				{ path: 'index.html', content: renderStatusPage(model, now), encoding: 'utf8' },
				{ path: 'status.json', content: json, encoding: 'utf8' },
			];
			await this.ctx.uploads.deployInline(principal, project, files, { promote: true, message: `Status: ${STATE_TEXT[model.overall]}` });
			this.ctx.sqlite.run('UPDATE status_pages SET published_hash = ?, published_at = ?, publish_error = NULL WHERE id = ?', [hash, now, row.id]);
			return true;
		} catch (error) {
			const message = ((error as Error)?.message ?? String(error)).slice(0, 500);
			this.ctx.sqlite.run('UPDATE status_pages SET publish_error = ? WHERE id = ?', [message, row.id]);
			if (!(error instanceof CoreError)) console.error(`[status-pages] ${row.slug} could not publish:`, message);
			return false;
		}
	}

	/** Publish now on request, even when nothing changed. */
	async republish(principal: Principal, ref: string): Promise<StatusPageView> {
		this.#requireEdit(principal);
		const row = this.#row(principal, ref);
		await this.publish(principal.orgId, row.id, { force: true });
		return this.get(principal, row.id);
	}

	/** Render without publishing (the dashboard's preview). */
	preview(principal: Principal, ref: string): string {
		this.#requireRead(principal);
		const row = this.#row(principal, ref);
		return renderStatusPage(this.#model(row, this.ctx.now()), this.ctx.now());
	}
}

function ratio(days: Array<{ uptime: number | null }>): number | null {
	const measured = days.filter((day) => day.uptime !== null);
	return measured.length ? measured.reduce((sum, day) => sum + day.uptime!, 0) / measured.length : null;
}
