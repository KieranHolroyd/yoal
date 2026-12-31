import { requireMcpAuth } from '@better-auth/mcp';
import { WORKLOAD_IDENTITY_AUDIENCE } from '@yoal/contracts';
import { auth } from '#lib/server/auth.js';
import { mcpAvailable, mcpResource } from '#lib/server/config.js';
import { core } from '#lib/server/core.js';
import { mcpHandler } from '#lib/server/mcp.js';
import { grantRevokedResponse } from '#lib/server/mcp-grant.js';
import { MCP_TOOLSET_SUMMARY, parseToolsets } from '#lib/server/mcp/toolsets.js';
import { principalFromMcpKey, principalFromYoalBearer } from '#lib/server/principal.js';
import type { RequestHandler } from './$types';

/**
 * Remote MCP endpoint (Streamable HTTP). requireMcpAuth verifies the bearer JWT against
 * our JWKS (signature, issuer, audience = mcpResource, expiry) and answers unauthenticated
 * calls with an RFC 9728 WWW-Authenticate challenge so clients can start OAuth.
 *
 * The JWT alone outlives a revoked grant (it is never stored), so each call also checks that the
 * user's grant for this client still stands (Settings → Connected apps): a revoked one gets the
 * same challenge, and the client has to ask for consent again.
 */
const handle = requireMcpAuth(
	auth,
	(request, claims) => {
		const clientId = String(claims.azp ?? claims.client_id ?? '');
		const userId = typeof claims.sub === 'string' ? claims.sub : '';
		if (userId && clientId) {
			const issuedAt = typeof claims.iat === 'number' ? claims.iat : undefined;
			if (!core.connectedApps.grantActive(userId, clientId, issuedAt)) return grantRevokedResponse(mcpResource);
			try {
				core.connectedApps.touch(userId, clientId);
			} catch (error) {
				console.warn('[mcp] could not record client use:', error);
			}
		}
		return mcpHandler.fetch(request, {
			authInfo: {
				token: request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '',
				clientId,
				scopes: typeof claims.scope === 'string' ? claims.scope.split(' ') : [],
				expiresAt: claims.exp,
				extra: { sub: claims.sub },
			},
		});
	},
	{ resource: mcpResource },
);

/**
 * OAuth first (better-auth verifies the audience-bound user JWT). A workload or STS token is not
 * one of those, so a 401 from that path falls back to Yoal's ring: it must carry `aud` `yoal`
 * (or this MCP resource) and names a service account, whose bindings and token restriction become
 * the principal. Anything else keeps the original OAuth challenge so clients can start sign-in.
 */
async function handleWithYoalToken(request: Request): Promise<Response> {
	const response = await handle(request);
	if (response.status !== 401) return response;
	const token = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ?? '';
	if (!token) return response;
	const principal = await principalFromYoalBearer(token, request, {
		workloadAudiences: [WORKLOAD_IDENTITY_AUDIENCE],
		stsAudiences: [WORKLOAD_IDENTITY_AUDIENCE, mcpResource],
	});
	if (!principal) return response;
	return mcpHandler.fetch(request, {
		authInfo: {
			token,
			clientId: `service-account:${principal.userId}`,
			scopes: [...principal.permissions],
			extra: { principal },
		},
	});
}

/**
 * An API key instead of OAuth (D540). A refused key gets no OAuth challenge: the client was
 * told to use a key, and a sign-in window would not explain what is wrong with it.
 */
async function handleWithApiKey(request: Request, key: string): Promise<Response> {
	const result = await principalFromMcpKey(request);
	if ('refused' in result) {
		const [status, message] =
			result.refused === 'policy'
				? [403, 'This organisation does not allow new MCP connections. An admin can change that in the token policy, under Settings → People & access → Single sign-on.']
				: [401, 'This API key was not accepted. It may be mistyped, revoked, expired or not allowed from this address. Make a new one under Settings → API keys.'];
		return Response.json(
			{ jsonrpc: '2.0', error: { code: -32000, message }, id: null },
			{ status: Number(status), headers: { 'WWW-Authenticate': 'Bearer error="invalid_token"' } },
		);
	}
	const { principal } = result;
	return mcpHandler.fetch(request, {
		authInfo: {
			token: key,
			clientId: `api-key:${principal.keyId}`,
			// The ceiling, not the role's set: a guest's permissions live in project bindings.
			scopes: [...(principal.restriction?.permissions ?? principal.permissions)],
			extra: { principal },
		},
	});
}

function authenticate(request: Request): Promise<Response> {
	const token = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '')?.[1];
	return token?.startsWith('yoal_') ? handleWithApiKey(request, token) : handleWithYoalToken(request);
}

/** An install without HTTPS has no MCP (config.ts `mcpAvailable`): say why instead of a challenge. */
function unavailable(): Response {
	return Response.json(
		{ error: 'MCP needs HTTPS. Install with a platform domain and TLS to use it.' },
		{ status: 404 },
	);
}

/**
 * `?toolsets=deploy,logs` narrows `tools/list` to those toolsets plus `core` (D352). A name that is
 * not a toolset is refused when the client connects, with the valid names, rather than leaving the
 * agent with a silently smaller catalogue.
 */
function invalidToolsets(request: Request): Response | undefined {
	const parsed = parseToolsets(new URL(request.url).searchParams.get('toolsets'));
	if (parsed.ok) return undefined;
	return Response.json(
		{ error: 'invalid_toolsets', message: parsed.error, toolsets: MCP_TOOLSET_SUMMARY },
		{ status: 400 },
	);
}

const serve = (request: Request) =>
	mcpAvailable ? (invalidToolsets(request) ?? authenticate(request)) : unavailable();

export const POST: RequestHandler = ({ request }) => serve(request);
export const GET: RequestHandler = ({ request }) => serve(request);
export const DELETE: RequestHandler = ({ request }) => serve(request);
