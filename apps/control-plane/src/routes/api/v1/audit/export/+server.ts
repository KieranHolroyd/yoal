import type { RequestHandler } from './$types';
import { parseAuditTime, type AuditEntry } from '@yoal/core';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';
import { csvCell } from '#lib/logs/export.js';

/** Columns of the CSV export, in order (the NDJSON export has the same fields). */
const COLUMNS = [
	'created_at',
	'id',
	'actor_type',
	'actor_id',
	'client_id',
	'action',
	'resource',
	'resource_id',
	'result',
	'error',
	'operation_id',
	'args'
] as const;

function csvRow(entry: AuditEntry): string {
	return [
		new Date(entry.createdAt).toISOString(),
		entry.id,
		entry.actorType,
		entry.actorId,
		entry.clientId,
		entry.action,
		entry.resource,
		entry.resourceId,
		entry.result,
		entry.error,
		entry.operationId,
		entry.argsJson
	]
		.map(csvCell)
		.join(',');
}

function ndjsonRow(entry: AuditEntry): string {
	const args = ((): unknown => {
		try {
			return entry.argsJson ? JSON.parse(entry.argsJson) : null;
		} catch {
			return entry.argsJson;
		}
	})();
	return JSON.stringify({
		createdAt: new Date(entry.createdAt).toISOString(),
		id: entry.id,
		actorType: entry.actorType,
		actorId: entry.actorId,
		clientId: entry.clientId,
		action: entry.action,
		resource: entry.resource,
		resourceId: entry.resourceId,
		result: entry.result,
		error: entry.error,
		operationId: entry.operationId,
		args
	});
}

/**
 * Download the org's audit log (D436): `?format=ndjson|csv` with the same filters as `GET
 * /api/v1/audit` (`action`, `resource`, `actor`, `from`, `to`). Streams newest first through the
 * audit cursor, a page (200 entries) at a time, up to 100,000 entries; a cut-off export ends with
 * a `truncated` line (NDJSON) or row (CSV). The export itself is audited.
 */
export const GET: RequestHandler = (event) =>
	route(() => {
		const principal = requirePrincipal(event);
		const query = event.url.searchParams;
		const format = query.get('format') === 'csv' ? 'csv' : 'ndjson';
		const pages = core.audit.exportPages({
			principal,
			format,
			action: query.get('action') || undefined,
			resource: query.get('resource') || undefined,
			actorId: query.get('actor') || undefined,
			from: parseAuditTime(query.get('from'), 'from'),
			to: parseAuditTime(query.get('to'), 'to')
		});
		// Run the access check and the export's own audit row now, so a refusal is a JSON error
		// rather than a broken download.
		const first = pages.next();
		const encoder = new TextEncoder();
		let pending: IteratorResult<AuditEntry[], { exported: number; truncated: boolean }> | null =
			first;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				if (format === 'csv') controller.enqueue(encoder.encode(`${COLUMNS.join(',')}\r\n`));
			},
			pull(controller) {
				const step = pending ?? pages.next();
				pending = null;
				if (step.done) {
					if (step.value.truncated)
						controller.enqueue(
							encoder.encode(
								format === 'csv'
									? `# truncated after ${step.value.exported} entries; narrow the range\r\n`
									: `${JSON.stringify({ truncated: true, exported: step.value.exported })}\n`
							)
						);
					controller.close();
					return;
				}
				const text =
					format === 'csv'
						? step.value.map((entry) => `${csvRow(entry)}\r\n`).join('')
						: step.value.map((entry) => `${ndjsonRow(entry)}\n`).join('');
				controller.enqueue(encoder.encode(text));
			},
			cancel() {
				void pages.return({ exported: 0, truncated: false });
			}
		});
		const stamp = new Date().toISOString().slice(0, 10);
		return new Response(stream, {
			headers: {
				'content-type': format === 'csv' ? 'text/csv; charset=utf-8' : 'application/x-ndjson',
				'content-disposition': `attachment; filename="audit-${stamp}.${format === 'csv' ? 'csv' : 'ndjson'}"`,
				'cache-control': 'no-store'
			}
		});
	});
