import type { RequestHandler } from './$types';
import { core } from '#lib/server/core.js';
import { route } from '#lib/server/api.js';
import { downloadResponse } from '#lib/server/download.js';
import { requirePrincipal } from '#lib/server/principal.js';

/** One attachment of a received message, always as a download: its content is the sender's. */
export const GET: RequestHandler = (event) =>
	route(async () => {
		const attachment = await core.email.inbound.attachment(
			requirePrincipal(event),
			event.params.id,
			Number(event.params.index)
		);
		return downloadResponse(attachment.content, attachment);
	});
