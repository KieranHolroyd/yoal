import { AI_WORKLOAD_JWT_AUDIENCE } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { handlePlaygroundStream, type AiPlaygroundDeps } from '#lib/server/ai-playground.js';
import type { RequestHandler } from './$types';

/** Lifetime of the gateway token minted for one playground run; a long answer still fits. */
const TOKEN_TTL_SECONDS = 300;

/**
 * Wired to the running core on every call, never at import, so a swapped core (tests) is honoured.
 * `YOAL_AI_GATEWAY_URL` points the playground at another gateway (a dev gateway on loopback);
 * by default it calls the public `https://ai.<content domain>/v1`, like an app would.
 */
const deps: AiPlaygroundDeps = {
	enabled: () => features.AI,
	canInvoke: (principal) => core.ctx.iam.can(principal, 'ai:invoke', { type: 'org' }),
	gatewayUrl: () => process.env.YOAL_AI_GATEWAY_URL?.trim() || core.ai.gateway.gatewayBaseUrl(),
	mintToken: (principal) =>
		core.ctx.signingKeys.sign(
			'workload',
			{
				sub: `user:${principal.userId}`,
				aud: AI_WORKLOAD_JWT_AUDIENCE,
				org_id: principal.orgId,
				// RFC 8693 `act`: the dashboard playground acting for this person.
				act: { sub: 'dashboard:ai-playground' }
			},
			TOKEN_TTL_SECONDS
		)
};

/** Streams one chat completion from the gateway for the playground (D464). */
export const POST: RequestHandler = ({ locals, request }) =>
	handlePlaygroundStream(deps, { principal: locals.principal, request });
