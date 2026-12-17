import {
	EDGE_CERT_FAIL_DAYS,
	EDGE_CERT_WARN_DAYS,
	EDGE_REPORT_STALE_MS,
	edgeFindings,
	summarizeFleetDoctor,
	type EdgeStatus,
	type FleetDoctorArea,
	type FleetDoctorCheck,
	type FleetDoctorReport,
	type FleetDoctorStatus,
	type HaCheck,
	type Principal,
} from '@yoal/contracts';
import { nodes as nodesTable } from '@yoal/db';
import type { CoreContext } from './context.ts';
import { CoreError } from './errors.ts';
import { edgeStatusFor } from './nodes.ts';
import { parseJson } from './util.ts';

/** Where each area is fixed in the dashboard, when a check has no more specific page. */
export const FLEET_DOCTOR_HREF: Readonly<Record<FleetDoctorArea, string>> = {
	nodes: '/nodes',
	ha: '/settings/high-availability',
	drain: '/nodes',
	updates: '/settings/updates',
	edge: '/nodes',
	certificates: '/settings/domains',
	backups: '/databases',
	disk: '/nodes',
	mesh: '/nodes/vpn',
};

const DAY_MS = 86_400_000;
/** A failed Yoal update older than this is history, not a current problem. */
const SELF_UPDATE_RECENT_MS = 7 * DAY_MS;

type NodeRow = typeof nodesTable.$inferSelect;

/**
 * Which doctor area an HA check belongs to (D440). The HA doctor's per-node entries (`nodes` with a
 * node subject, the data disk under `headroom`, the agent version under `node-capabilities`) go to
 * their own areas; every other HA check is `ha`.
 */
export function fleetAreaForHaCheck(check: Pick<HaCheck, 'id' | 'title' | 'subject'>): FleetDoctorArea {
	const onNode = check.subject?.kind === 'node';
	if (check.id === 'nodes' && onNode) return 'nodes';
	if (check.id === 'headroom' && onNode && check.title.includes('data disk')) return 'disk';
	if (check.id === 'node-capabilities' && onNode && check.title.includes('runs agent')) return 'updates';
	if (check.id === 'backups') return 'backups';
	if (check.id === 'certificates') return 'certificates';
	return 'ha';
}

/**
 * The fleet doctor (D440): one read-only report over the checks that already exist. It combines the
 * HA doctor (profile checks, each node's heartbeat, Caddy applied, drift, agent version and data
 * disk), drains, Yoal and node updates, each node's edge report (D442), certificate expiry and the
 * last ACME orders (D443), backup freshness on every profile, and the overlay mesh's fallen-back
 * pairs (D446). Every entry is pass, warn or fail with the fix and the dashboard page that fixes it.
 * HA checks that do not apply (`skip`) are left out. `GET /api/v1/doctor`, `yoal doctor` and the
 * fleet page's summary card all read this.
 */
export class FleetDoctorService {
	constructor(private readonly ctx: CoreContext) {}

	report(principal: Principal): FleetDoctorReport {
		if (!this.ctx.platformIam.allows(principal, 'platform:ha'))
			throw new CoreError('forbidden', 'The fleet doctor is for platform operators and admins.', 403);
		const now = this.ctx.now();
		const rows = this.ctx.db.select().from(nodesTable).all().sort((a, b) => a.name.localeCompare(b.name));
		const ha = this.ctx.haDoctor.doctor(principal);
		const checks: FleetDoctorCheck[] = [];
		const workloadsHa = ha.planes?.workloads !== undefined && ha.planes.workloads !== 'single';
		const anyHa = workloadsHa || ha.planes?.agent === 'ha' || ha.planes?.controlPlane === 'ha';
		// HA mode off (D519): a single-host install is not shown HA's gaps at all, not even as warnings.
		const haMode = this.ctx.cluster.haModeEnabled();
		for (const check of ha.checks) {
			if (check.status === 'skip' || check.id === 'backups') continue;
			const area = fleetAreaForHaCheck(check);
			if (area === 'ha' && !haMode) continue;
			const entry = fromHa(check, area, hrefForHa(check, area));
			// An HA gap on an install that runs no HA plane is worth seeing, not a failure (D441).
			if (area === 'ha' && !anyHa && entry.status === 'fail') entry.status = 'warn';
			checks.push(entry);
		}
		checks.push(...this.#backups(workloadsHa));
		checks.push(...this.#drains(rows));
		checks.push(...this.#updates(rows, now));
		checks.push(...this.#edge(rows, now));
		checks.push(...this.#certificates(rows, now));
		checks.push(...this.#mesh(rows));
		return summarizeFleetDoctor(checks, FLEET_DOCTOR_HREF, new Date(now).toISOString());
	}

	// ---------------------------------------------------------------- areas

	/** Backup freshness on every profile; without workload HA a missing off-node copy warns. */
	#backups(workloadsHa: boolean): FleetDoctorCheck[] {
		return this.ctx.haDoctor.backupChecks().flatMap((check) => {
			if (check.status === 'skip') return [];
			const status: FleetDoctorStatus = check.status === 'fail' && !workloadsHa ? 'warn' : check.status;
			const href = check.subject?.kind === 'database' ? `/databases/${encodeURIComponent(check.subject.name)}` : FLEET_DOCTOR_HREF.backups;
			return [{ ...fromHa(check, 'backups', href), status, id: 'backups' }];
		});
	}

	#drains(rows: NodeRow[]): FleetDoctorCheck[] {
		const draining = rows.filter((row) => row.status === 'draining');
		if (draining.length === 0)
			return [pass('drain', 'drain.none', 'No node is draining', ['Every node takes new placements.'])];
		return draining.map((row) => {
			const report = this.ctx.nodeDrain.report(row.id);
			const subject = { kind: 'node' as const, id: row.id, name: row.name };
			if (report.clear)
				return {
					area: 'drain' as const,
					id: 'drain.clear',
					title: `${row.name} is drained`,
					status: 'warn' as const,
					evidence: [`${row.name} is cordoned and nothing the drain knows about is left on it.`],
					fix: { kind: 'setting' as const, value: `Nodes → ${row.name}: remove it, or end the drain to take it back into placement.` },
					href: '/nodes',
					subject,
				};
			const blocked = report.items.filter((item) => item.state === 'blocked');
			return {
				area: 'drain' as const,
				id: 'drain.progress',
				title: blocked.length > 0 ? `${row.name}'s drain is blocked` : `${row.name} is draining`,
				status: (blocked.length > 0 ? 'fail' : 'warn') as FleetDoctorStatus,
				evidence: [
					`${report.items.length} item${report.items.length === 1 ? '' : 's'} left: ${report.items.filter((item) => item.state === 'moving').length} moving, ${report.items.filter((item) => item.state === 'waiting').length} waiting, ${blocked.length} blocked.`,
					...blocked.slice(0, 5).map((item) => `${item.kind} ${item.name}: ${item.detail}`),
				],
				fix: {
					kind: 'manual' as const,
					value: blocked.length > 0 ? blocked[0]!.detail : `Wait for the drain to finish; Nodes → ${row.name} → Drain shows each item.`,
				},
				href: '/nodes',
				subject,
			};
		});
	}

	/** The last Yoal update and every node's requested update (D99, D314). Agent versions come from the HA doctor. */
	#updates(rows: NodeRow[], now: number): FleetDoctorCheck[] {
		const out: FleetDoctorCheck[] = [];
		const last = this.ctx.sqlite
			.query<{ title: string; status: string; error: string | null; message: string | null; finished_at: number | null; updated_at: number }, []>(
				"SELECT title, status, error, message, finished_at, updated_at FROM activities WHERE source = 'self-update' ORDER BY created_at DESC LIMIT 1",
			)
			.get();
		if (last && (last.status === 'failed' || last.status === 'partial') && now - (last.finished_at ?? last.updated_at) <= SELF_UPDATE_RECENT_MS)
			out.push({
				area: 'updates',
				id: 'updates.self',
				title: `The last Yoal update failed: ${last.title}`,
				status: 'fail',
				evidence: [`${last.error ?? last.message ?? 'No error was recorded.'} (${new Date(last.finished_at ?? last.updated_at).toISOString()})`],
				fix: { kind: 'setting', value: 'Platform → Updates: read the run log, then retry the update; journalctl -u yoal-updater on the control-plane host has the detail.' },
				href: '/settings/updates',
				subject: null,
			});
		else if (last && !['succeeded', 'failed', 'partial', 'cancelled'].includes(last.status))
			out.push(pass('updates', 'updates.self', 'A Yoal update is running', [`${last.title}: ${last.message ?? last.status}.`], '/settings/updates'));
		else
			out.push(
				pass('updates', 'updates.self', 'Yoal updates', [last ? `Last update: ${last.title} (${last.status}).` : 'No update has run from the dashboard yet.'], '/settings/updates'),
			);
		for (const row of rows) {
			if (!row.updateVersion) continue;
			const failed = row.updateFailedGeneration >= row.updateGeneration;
			const subject = { kind: 'node' as const, id: row.id, name: row.name };
			out.push({
				area: 'updates',
				id: 'updates.node',
				title: failed ? `${row.name}'s update to ${row.updateVersion} failed` : `${row.name} is updating to ${row.updateVersion}`,
				status: failed ? 'fail' : 'warn',
				evidence: [failed ? (row.updateError ?? 'The node reported a failure without detail.') : `Requested ${row.updateRequestedAt ? new Date(row.updateRequestedAt).toISOString() : 'earlier'}; the node has not reported the new version yet.`],
				fix: failed
					? { kind: 'command', value: `yoal nodes update ${row.name} (a retry), after journalctl -u yoal-helper on ${row.name} shows why it failed` }
					: { kind: 'manual', value: `Wait for ${row.name}'s next heartbeat; if it never reports, check systemctl status yoal-agent on it.` },
				href: '/nodes',
				subject,
			});
		}
		return out;
	}

	/** Each node's edge report (D442): Caddy's verdict on the config, the last reload and its groups. */
	#edge(rows: NodeRow[], now: number): FleetDoctorCheck[] {
		const out: FleetDoctorCheck[] = [];
		const unreported: string[] = [];
		for (const row of rows) {
			const edge = edgeStatusFor(row.edgeStatusJson);
			if (!edge || row.edgeStatusAt === null) {
				if (row.status !== 'pending') unreported.push(row.name);
				continue;
			}
			// A silent node is the `nodes` area's failure; its last edge report is no longer evidence.
			if (now - row.edgeStatusAt > EDGE_REPORT_STALE_MS) continue;
			const subject = { kind: 'node' as const, id: row.id, name: row.name };
			const findings = edgeFindings({ ...edge, certificates: undefined }, now);
			const bad = findings.filter((finding) => finding.tone === 'fail' || finding.tone === 'warn');
			if (bad.length === 0) {
				out.push(pass('edge', 'edge.node', `${row.name}'s edge is healthy`, findings.map((finding) => finding.detail), '/nodes', subject));
				continue;
			}
			for (const finding of bad)
				out.push({
					area: 'edge',
					id: `edge.${finding.key}`,
					title: `${row.name}: ${finding.label}`,
					status: finding.tone === 'fail' ? 'fail' : 'warn',
					evidence: [finding.detail],
					fix: edgeFix(finding.key, row.name),
					href: '/nodes',
					subject,
				});
		}
		if (unreported.length > 0)
			out.push(
				pass('edge', 'edge.unreported', 'Edge status not reported by every node', [
					`${unreported.join(', ')} ${unreported.length === 1 ? 'runs an agent' : 'run agents'} that predate the edge report; the doctor still sees their heartbeat and whether Caddy is applied.`,
				]),
			);
		return out;
	}

	/** Shared certificates and their last ACME orders (D443), and what each node actually serves. */
	#certificates(rows: NodeRow[], now: number): FleetDoctorCheck[] {
		const out: FleetDoctorCheck[] = [];
		const orders = new Map(this.ctx.certificates.orderResults().map((order) => [order.host, order]));
		for (const cert of this.ctx.certificates.expiries()) {
			const days = Math.floor((cert.notAfter - now) / DAY_MS);
			const order = orders.get(cert.host);
			const status: FleetDoctorStatus = days < EDGE_CERT_FAIL_DAYS ? 'fail' : days < EDGE_CERT_WARN_DAYS || order?.ok === false ? 'warn' : 'pass';
			const evidence = [
				days < 0 ? `${cert.host} (${cert.source}) expired ${-days} d ago.` : `${cert.host} (${cert.source}) expires in ${days} d (${new Date(cert.notAfter).toISOString()}).`,
				...(order ? [order.ok ? `Last order ${new Date(order.at).toISOString()}: issued.` : `Last order ${new Date(order.at).toISOString()} failed: ${order.error ?? 'no detail'}`] : []),
			];
			out.push({
				area: 'certificates',
				id: 'certificates.shared',
				title: status === 'pass' ? `${cert.host}'s shared certificate` : `${cert.host}'s shared certificate ${days < 0 ? 'has expired' : order?.ok === false ? 'failed to renew' : `expires in ${days} d`}`,
				status,
				evidence,
				fix:
					status === 'pass'
						? null
						: cert.source === 'byo'
							? { kind: 'manual', value: `Upload a renewed certificate for ${cert.host}: POST /api/v1/cluster/certificates` }
							: { kind: 'manual', value: `Reissue it: POST /api/v1/cluster/certificates/${cert.host}/reissue; the control-plane journal has the ACME error` },
				href: FLEET_DOCTOR_HREF.certificates,
				subject: { kind: 'ingress', id: cert.host, name: cert.host },
			});
		}
		for (const order of orders.values())
			if (!order.ok && !out.some((check) => check.subject?.id === order.host))
				out.push({
					area: 'certificates',
					id: 'certificates.order',
					title: `${order.host} has no certificate: the order failed`,
					status: 'fail',
					evidence: [`Order at ${new Date(order.at).toISOString()} failed: ${order.error ?? 'no detail'}`],
					fix: { kind: 'manual', value: `Check DNS for ${order.host} points at an ingress and port 80 reaches it (HTTP-01), or the DNS token (DNS-01); the next sweep retries.` },
					href: FLEET_DOCTOR_HREF.certificates,
					subject: { kind: 'ingress', id: order.host, name: order.host },
				});
		// What each node's Caddy serves, from the edge report or (older agents) the stats probe.
		for (const row of rows) {
			if (row.lastHeartbeatAt === null || now - row.lastHeartbeatAt > EDGE_REPORT_STALE_MS) continue;
			const edge = edgeStatusFor(row.edgeStatusJson);
			const served =
				edge?.certificates ?? parseJson<{ certs?: Array<{ host: string; notAfter: string }> } | null>(row.statsJson, null)?.certs ?? [];
			if (served.length === 0) continue;
			const [finding] = edgeFindings({ certificates: served } satisfies EdgeStatus, now);
			if (!finding) continue;
			const subject = { kind: 'node' as const, id: row.id, name: row.name };
			if (finding.tone === 'ok') {
				out.push(pass('certificates', 'certificates.served', `${row.name} serves valid certificates`, [finding.detail], '/nodes', subject));
				continue;
			}
			out.push({
				area: 'certificates',
				id: 'certificates.served',
				title: `${row.name}: ${finding.label}`,
				status: finding.tone === 'fail' ? 'fail' : 'warn',
				evidence: [finding.detail],
				fix: {
					kind: 'manual',
					value: `Caddy renews on its own from 30 d out; a certificate this close means it cannot. On ${row.name}: journalctl -u caddy (or yoal-caddy) for the ACME error, and check the host's DNS and port 80.`,
				},
				href: '/nodes',
				subject,
			});
		}
		return out;
	}

	/** Mesh pairs that fell back to their hub, with the last probe error (D446). Nothing in hub mode. */
	#mesh(rows: NodeRow[]): FleetDoctorCheck[] {
		const mesh = this.ctx.overlayMesh.summary();
		if (mesh.mode !== 'mesh') return [];
		const names = new Map(rows.map((row) => [row.id, row.name]));
		const name = (id: string) => names.get(id) ?? id;
		const relayed = mesh.pairs.filter((pair) => pair.state === 'relayed');
		if (relayed.length === 0)
			return [pass('mesh', 'mesh.pairs', 'Mesh pairs', [`${mesh.direct} direct, ${mesh.probing} probing, none relayed.`], '/nodes/vpn')];
		return relayed.map((pair) => ({
			area: 'mesh' as const,
			id: 'mesh.relayed',
			title: `${name(pair.a)} ↔ ${name(pair.b)} is relayed through a hub`,
			status: 'warn' as const,
			evidence: [
				pair.lastError ? `${pair.lastError}${pair.lastErrorAt ? ` (${pair.lastErrorAt})` : ''}` : 'No probe error recorded.',
				`${pair.attempts} failed probe${pair.attempts === 1 ? '' : 's'}; next try ${pair.retryAt ?? 'when an endpoint changes'}.`,
			],
			fix: {
				kind: 'manual' as const,
				value: `Allow UDP 51820 between ${name(pair.a)} and ${name(pair.b)}, or put them on one private network; the hub keeps carrying their traffic meanwhile.`,
			},
			href: '/nodes/vpn',
			subject: { kind: 'node' as const, id: pair.a, name: name(pair.a) },
		}));
	}
}

function pass(
	area: FleetDoctorArea,
	id: string,
	title: string,
	evidence: string[],
	href: string = FLEET_DOCTOR_HREF[area],
	subject: FleetDoctorCheck['subject'] = null,
): FleetDoctorCheck {
	return { area, id, title, status: 'pass', evidence, fix: null, href, subject };
}

function fromHa(check: HaCheck, area: FleetDoctorArea, href: string): FleetDoctorCheck {
	return {
		area,
		id: check.id,
		title: check.title,
		status: check.status === 'skip' ? 'pass' : check.status,
		evidence: check.evidence,
		fix: check.status === 'pass' ? null : check.fix,
		href,
		subject: check.subject ?? null,
	};
}

function hrefForHa(check: HaCheck, area: FleetDoctorArea): string {
	if (check.subject?.kind === 'database') return `/databases/${encodeURIComponent(check.subject.name)}`;
	if (area === 'ha' && (check.id === 'overlay-links' || check.id === 'clocks' || check.id === 'node-capabilities')) return '/nodes';
	return FLEET_DOCTOR_HREF[area];
}

function edgeFix(key: string, node: string): FleetDoctorCheck['fix'] {
	switch (key) {
		case 'validate':
		case 'reload':
			return { kind: 'manual', value: `On ${node}: journalctl -u yoal-agent for the rejected config and journalctl -u caddy (or yoal-caddy) for Caddy's reason; the previous config keeps serving meanwhile.` };
		case 'groups':
			return { kind: 'command', value: `On ${node}: sudo systemctl restart caddy (it then starts with its SupplementaryGroups drop-in); sudo yoal-helper check confirms it.` };
		case 'fetch':
			return { kind: 'manual', value: `${node} could not fetch the shared certificates: check that it reaches the control plane (journalctl -u yoal-agent); it keeps serving the last ones it fetched.` };
		default:
			return { kind: 'manual', value: `See ${node}'s agent log: journalctl -u yoal-agent.` };
	}
}
