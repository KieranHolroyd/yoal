import type { RequestHandler } from './$types';
import * as z from 'zod';
import { bucketNameSchema } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { readJson, route } from '#lib/server/api.js';
import { requirePrincipal } from '#lib/server/principal.js';

/**
 * Direct uploads (D415): files over the control-plane limit go from the browser to the instance's
 * public host. `start` plans a single presigned PUT or a multipart upload, `parts` signs a batch
 * of part URLs, `complete` assembles the parts from the store's own list, `abort` drops them.
 */
const inputSchema = z
	.object({
		bucket: bucketNameSchema,
		action: z.enum(['start', 'parts', 'complete', 'abort'])
	})
	.passthrough();

export const POST: RequestHandler = (event) =>
	route(async () => {
		const principal = requirePrincipal(event);
		const { bucket, action, ...rest } = await readJson(event.request, inputSchema);
		const name = event.params.name;
		switch (action) {
			case 'start':
				return core.storageObjects.directUpload(principal, name, bucket, rest);
			case 'parts':
				return core.storageObjects.multipartParts(principal, name, bucket, rest);
			case 'complete':
				return core.storageObjects.multipartComplete(principal, name, bucket, rest);
			case 'abort':
				await core.storageObjects.multipartAbort(principal, name, bucket, rest);
				return { ok: true };
		}
	});
