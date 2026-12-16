import type { RequestHandler } from './$types';
import { emailDmarcRampSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** Start the staged DMARC ramp, p=none to quarantine (D418). Body: `{ days? }` per stage. */
export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const input = await readJson(event.request, emailDmarcRampSchema);
		return { domain: await core.email.startDmarcRamp(principal, event.params.name, input) };
	});

/** Stop the ramp where it is; the published record is left as it is. */
export const DELETE: RequestHandler = (event) =>
	route(() => ({ domain: core.email.stopDmarcRamp(requirePrincipal(event), event.params.name) }));
