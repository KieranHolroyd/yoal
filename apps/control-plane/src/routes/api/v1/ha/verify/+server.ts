import * as z from 'zod';
import type { RequestHandler } from './$types';
import { json, readJson, route } from '#lib/server/api.js';
import { latestVerification, revertVerification } from '#lib/server/ha-verify.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * HA post-apply verification (D451). `GET`: the last run, evaluated now (`HaVerifyView`, or
 * `null` before the first Turn on/Apply). `POST { id }`: revert a failed run, exactly what its
 * step changed (a profile revert writes the cluster settings back; a flags revert queues yoal.env
 * as it was, which restarts the control plane). Reverting is a platform admin's, like Turn on.
 * Not an MCP tool.
 */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		return json(latestVerification(principal), 200, { 'cache-control': 'no-store' });
	});

const revertSchema = z.object({ id: z.string().min(1).max(64) }).strict();

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const { id } = await readJson(event.request, revertSchema);
		const outcome = revertVerification(principal, id);
		if (!outcome.ok) return json({ error: 'revert', message: outcome.message }, outcome.status);
		return json({ message: outcome.message }, 202, { 'cache-control': 'no-store' });
	});
