import { AI_WORKLOAD_JWT_AUDIENCE } from '@yoal/contracts';
import { core } from '#lib/server/core.js';
import { features } from '#lib/server/config.js';
import { handlePlaygroundInvoke, type AiPlaygroundDeps } from '#lib/server/ai-playground.js';
import type { RequestHandler } from './$types';

const TOKEN_TTL_SECONDS = 300;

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
				act: { sub: 'dashboard:ai-playground' }
			},
			TOKEN_TTL_SECONDS
		)
};

/** Proxies non-chat AI service playground runs (moderation, detection, OCR, TTS, transcription, embeddings, rerank). */
export const POST: RequestHandler = ({ locals, request }) =>
	handlePlaygroundInvoke(deps, { principal: locals.principal, request });
