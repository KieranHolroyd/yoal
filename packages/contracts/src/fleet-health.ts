import * as z from 'zod';
import type { HaCheckFix, HaCheckSubject } from './ha-check.ts';

/**
 * One view of fleet health (D440–D446): the fleet doctor's report, each node's edge status as its
 * heartbeat carries it, and the HA role map the topology and fleet pages draw. Everything here is
 * read-only evidence; nothing in this file changes the fleet.
 */

// ------------------------------------------------------------------ edge status (heartbeat)

/** Most certificates one heartbeat's edge report carries (the same cap as `stats.certs`). */
export const EDGE_CERTIFICATES_MAX = 200;

const isoTime = z.string().max(40);

/** One verdict with when it was reached; `error` is the first line of what went wrong. */
export const edgeResultSchema = z.object({
	ok: z.boolean(),
	at: isoTime,
	error: z.string().max(2_000).nullable().optional(),
});
export type EdgeResult = z.infer<typeof edgeResultSchema>;

/**
 * A node's edge, as its agent sees it (D442). Every field is optional so an older agent (none of
 * it) and an older control plane (drops the whole object) both keep working.
 *
 * - `validate`: Caddy's verdict on the config the agent rendered from the current desired state.
 *   Caddy validates and provisions a config inside the running process (its own user and groups)
 *   before it swaps it in, so a rejected config is a `false` here while the previous one serves.
 *   `version` is the desired-state version the config was rendered from.
 * - `reload`: the last time the agent loaded a config into Caddy (a change, or a re-apply after
 *   Caddy restarted), how long it took and whether Caddy took it.
 * - `caddyGroups`: whether the running Caddy process is in the agent's group, so it can read the
 *   sites and certificates the agent writes. Null `ok` means it could not be read (no `/proc`, a
 *   hidden process): unknown, not a problem.
 * - `certificates`: what the local Caddy serves, probed with a TLS handshake: expiry and issuer.
 * - `certificateFetch`: the last shared-certificate fetch from the control plane (only while
 *   `SHARED_CERTIFICATES` distributes them); per-node ACME orders happen inside Caddy and have no
 *   result the agent can read.
 */
export const edgeStatusSchema = z
	.object({
		validate: edgeResultSchema.extend({ version: z.number().int().nonnegative().nullable().optional() }).nullable(),
		reload: edgeResultSchema.extend({ durationMs: z.number().int().nonnegative().nullable().optional() }).nullable(),
		caddyGroups: z
			.object({ ok: z.boolean().nullable(), at: isoTime, detail: z.string().max(500).nullable().optional() })
			.nullable(),
		certificates: z
			.array(
				z.object({
					host: z.string().max(253),
					notAfter: isoTime,
					issuer: z.string().max(200).nullable().optional(),
				}),
			)
			.max(EDGE_CERTIFICATES_MAX),
		certificateFetch: edgeResultSchema.nullable(),
	})
	.partial();
export type EdgeStatus = z.infer<typeof edgeStatusSchema>;

/** Days before expiry a served certificate warns, and fails (DESIGN §8's 14 d alert, and 3 d). */
export const EDGE_CERT_WARN_DAYS = 14;
export const EDGE_CERT_FAIL_DAYS = 3;
/** An edge report older than this is not evidence (the node stopped heartbeating). */
export const EDGE_REPORT_STALE_MS = 5 * 60_000;

export type EdgeTone = 'ok' | 'warn' | 'fail' | 'unknown';

/** One problem (or all-clear) with a node's edge, for a badge and the doctor alike. */
export interface EdgeFinding {
	key: 'validate' | 'reload' | 'groups' | 'certificate' | 'fetch';
	tone: EdgeTone;
	/** Short badge text: "config rejected", "cert 5 d". */
	label: string;
	/** One sentence with the numbers, for a tooltip or the doctor's evidence. */
	detail: string;
}

const DAY_MS = 86_400_000;

function firstLine(value: string | null | undefined): string {
	return (value ?? '').split('\n')[0]!.trim().slice(0, 300) || 'no detail';
}

/**
 * What a node's edge report says, worst first. Pure, so the nodes page badges, the fleet doctor and
 * the tests read one rule. An empty report (an agent that predates it) yields nothing.
 */
export function edgeFindings(edge: EdgeStatus | null | undefined, now: number): EdgeFinding[] {
	if (!edge) return [];
	const out: EdgeFinding[] = [];
	if (edge.validate) {
		const v = edge.validate;
		out.push(
			v.ok
				? { key: 'validate', tone: 'ok', label: 'config valid', detail: `Caddy accepted the config${v.version != null ? ` for v${v.version}` : ''} at ${v.at}.` }
				: {
						key: 'validate',
						tone: 'fail',
						label: 'config rejected',
						detail: `Caddy rejected the config${v.version != null ? ` for v${v.version}` : ''} at ${v.at}: ${firstLine(v.error)}`,
					},
		);
	}
	if (edge.reload) {
		const r = edge.reload;
		out.push(
			r.ok
				? { key: 'reload', tone: 'ok', label: 'reloaded', detail: `Last reload at ${r.at}${r.durationMs != null ? ` (${r.durationMs} ms)` : ''}.` }
				: { key: 'reload', tone: 'fail', label: 'reload failed', detail: `The reload at ${r.at} failed: ${firstLine(r.error)}` },
		);
	}
	if (edge.caddyGroups) {
		const g = edge.caddyGroups;
		out.push(
			g.ok === false
				? {
						key: 'groups',
						tone: 'fail',
						label: 'Caddy lacks group',
						detail: `The running Caddy is not in the agent's group, so it cannot read the sites the agent writes${g.detail ? ` (${g.detail})` : ''}.`,
					}
				: g.ok === true
					? { key: 'groups', tone: 'ok', label: 'Caddy group ok', detail: `The running Caddy is in the agent's group (checked ${g.at}).` }
					: { key: 'groups', tone: 'unknown', label: 'Caddy group unknown', detail: g.detail ?? 'The Caddy process could not be inspected.' },
		);
	}
	const certs = [...(edge.certificates ?? [])]
		.map((cert) => ({ ...cert, ms: Date.parse(cert.notAfter) }))
		.filter((cert) => Number.isFinite(cert.ms))
		.sort((a, b) => a.ms - b.ms);
	const soonest = certs[0];
	if (soonest) {
		const days = Math.floor((soonest.ms - now) / DAY_MS);
		const issuer = soonest.issuer ? ` from ${soonest.issuer}` : '';
		const tone: EdgeTone = days < EDGE_CERT_FAIL_DAYS ? 'fail' : days < EDGE_CERT_WARN_DAYS ? 'warn' : 'ok';
		out.push({
			key: 'certificate',
			tone,
			label: soonest.ms <= now ? 'cert expired' : `cert ${days} d`,
			detail:
				soonest.ms <= now
					? `${soonest.host}'s certificate${issuer} expired at ${soonest.notAfter}.`
					: `${soonest.host}'s certificate${issuer} expires in ${days} d (${soonest.notAfter})${certs.length > 1 ? `; ${certs.length} certificates served` : ''}.`,
		});
	}
	if (edge.certificateFetch) {
		const f = edge.certificateFetch;
		if (!f.ok)
			out.push({ key: 'fetch', tone: 'warn', label: 'cert fetch failed', detail: `The shared-certificate fetch at ${f.at} failed: ${firstLine(f.error)}` });
		else out.push({ key: 'fetch', tone: 'ok', label: 'certs fetched', detail: `Shared certificates fetched at ${f.at}.` });
	}
	const rank: Record<EdgeTone, number> = { fail: 0, warn: 1, unknown: 2, ok: 3 };
	return out.sort((a, b) => rank[a.tone] - rank[b.tone]);
}

// ------------------------------------------------------------------ fleet doctor

export const fleetDoctorStatuses = ['pass', 'warn', 'fail'] as const;
export type FleetDoctorStatus = (typeof fleetDoctorStatuses)[number];

/** The doctor's areas, in display order. Never renumber or reuse one: scripts key on them. */
export const fleetDoctorAreas = ['nodes', 'ha', 'drain', 'updates', 'edge', 'certificates', 'backups', 'disk', 'mesh'] as const;
export type FleetDoctorArea = (typeof fleetDoctorAreas)[number];

export const fleetDoctorAreaLabels: Readonly<Record<FleetDoctorArea, string>> = {
	nodes: 'Nodes and heartbeats',
	ha: 'High availability',
	drain: 'Drains',
	updates: 'Updates',
	edge: 'Edge (Caddy)',
	certificates: 'Certificates',
	backups: 'Backups',
	disk: 'Disk pressure',
	mesh: 'Overlay mesh',
};

export interface FleetDoctorCheck {
	area: FleetDoctorArea;
	/** Stable within an area: the HA check id, or a name such as `edge.validate`. */
	id: string;
	title: string;
	status: FleetDoctorStatus;
	/** What was observed, with the numbers. Never a secret. */
	evidence: string[];
	/** The exact fix; null on `pass`. */
	fix: HaCheckFix | null;
	/** The dashboard page where this is fixed (always set), e.g. `/nodes` or `/databases/db_1`. */
	href: string;
	subject: HaCheckSubject | null;
}

export interface FleetDoctorAreaSummary {
	area: FleetDoctorArea;
	label: string;
	/** The worst status in the area. */
	status: FleetDoctorStatus;
	counts: Record<FleetDoctorStatus, number>;
	/** Where to go for this area as a whole. */
	href: string;
}

export interface FleetDoctorReport {
	/** False when any check fails; `yoal doctor` exits 1. */
	ok: boolean;
	counts: Record<FleetDoctorStatus, number>;
	areas: FleetDoctorAreaSummary[];
	/** Failures first, then warnings, then passes; area order within a status. */
	checks: FleetDoctorCheck[];
	generatedAt: string;
}

/** Summaries, order and `ok` for a list of checks: the one rule every surface uses. */
export function summarizeFleetDoctor(
	checks: readonly FleetDoctorCheck[],
	areaHref: Readonly<Record<FleetDoctorArea, string>>,
	generatedAt: string,
): FleetDoctorReport {
	const zero = (): Record<FleetDoctorStatus, number> => ({ pass: 0, warn: 0, fail: 0 });
	const counts = zero();
	const byArea = new Map<FleetDoctorArea, Record<FleetDoctorStatus, number>>();
	for (const check of checks) {
		counts[check.status] += 1;
		const area = byArea.get(check.area) ?? zero();
		area[check.status] += 1;
		byArea.set(check.area, area);
	}
	const areas = fleetDoctorAreas
		.filter((area) => byArea.has(area))
		.map((area) => {
			const c = byArea.get(area)!;
			return {
				area,
				label: fleetDoctorAreaLabels[area],
				status: (c.fail > 0 ? 'fail' : c.warn > 0 ? 'warn' : 'pass') as FleetDoctorStatus,
				counts: c,
				href: areaHref[area],
			};
		});
	const rank: Record<FleetDoctorStatus, number> = { fail: 0, warn: 1, pass: 2 };
	const areaRank = new Map(fleetDoctorAreas.map((area, index) => [area, index]));
	const sorted = checks
		.map((check, index) => ({ check, index }))
		.sort(
			(a, b) =>
				rank[a.check.status] - rank[b.check.status] ||
				areaRank.get(a.check.area)! - areaRank.get(b.check.area)! ||
				a.index - b.index,
		)
		.map(({ check }) => check);
	return { ok: counts.fail === 0, counts, areas, checks: sorted, generatedAt };
}

// ------------------------------------------------------------------ HA roles

/** A role a node holds in the HA picture, as one short token for diffing and display. */
export type HaRoleToken = `control:${string}` | `db-primary:${string}` | `db-replica:${string}`;

export interface HaNodeRoles {
	nodeId: string;
	name: string;
	/** `primary`, `standby`, `standby-behind`, `joining`, `promoting`, … or null off the control plane. */
	control: string | null;
	/** Databases whose primary runs here. */
	databasePrimaries: Array<{ id: string; name: string }>;
	/** Databases with a replica here (not being removed). */
	databaseReplicas: Array<{ id: string; name: string; status: string }>;
	/** Set when this node's roles changed in the last recorded change (the last failover). */
	changed: { at: string; before: string[]; after: string[] } | null;
}

export interface HaRolesView {
	/** The arbiter is the platform object store, not a node (HA-PLAN W9). Null while control HA is off. */
	arbiter: { kind: string; ok: boolean | null; detail: string | null } | null;
	/** True while `CONTROL_STANDBY` runs the control-plane lease. */
	controlStandby: boolean;
	nodes: HaNodeRoles[];
	/** When the roles last changed (the last failover or switchover seen), or null if never seen. */
	lastChangeAt: string | null;
	generatedAt: string;
}

/** Every role a node holds, as sorted tokens: what the change detector compares. */
export function haRoleTokens(roles: Pick<HaNodeRoles, 'control' | 'databasePrimaries' | 'databaseReplicas'>): string[] {
	return [
		...(roles.control ? [`control:${roles.control}`] : []),
		...roles.databasePrimaries.map((db) => `db-primary:${db.name}`),
		...roles.databaseReplicas.map((db) => `db-replica:${db.name}`),
	].sort();
}

/**
 * Which nodes' roles differ between two snapshots (`nodeId → tokens`). A node that appears or
 * disappears with no roles is not a change; a transient control role (`joining`, `promoting`) is
 * compared like any other.
 */
export function diffHaRoles(
	before: Readonly<Record<string, string[]>>,
	after: Readonly<Record<string, string[]>>,
): Array<{ nodeId: string; before: string[]; after: string[] }> {
	const ids = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
	const out: Array<{ nodeId: string; before: string[]; after: string[] }> = [];
	for (const id of ids) {
		const a = [...(before[id] ?? [])].sort();
		const b = [...(after[id] ?? [])].sort();
		if (a.length === b.length && a.every((token, index) => token === b[index])) continue;
		out.push({ nodeId: id, before: a, after: b });
	}
	return out;
}
