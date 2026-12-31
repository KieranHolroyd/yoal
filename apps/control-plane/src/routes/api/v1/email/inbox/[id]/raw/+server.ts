import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { downloadResponse } from '#lib/server/download.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** The message exactly as it arrived (`.eml`), always as a download. */
export const GET: RequestHandler = (event) =>
	route(async () =>
		downloadResponse(await core.email.inbound.raw(requirePrincipal(event), event.params.id), {
			filename: `${event.params.id}.eml`,
			contentType: 'message/rfc822'
		})
	);
