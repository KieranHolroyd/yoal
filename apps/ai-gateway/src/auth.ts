import { createHash, createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import {
	AI_WORKLOAD_JWT_AUDIENCE,
	aiKeyLimitsSchema,
	type AiGatewayDesired,
	type AiGatewayKey,
	type AiGatewayPolicy,
	type AiKeyLimits,
} from '@yoal/contracts';

export interface AuthenticatedCaller {
	kind: 'key' | 'workload-jwt';
	orgId: string;
	projectId: string | null;
	keyId: string | null;
	models: readonly string[];
	limits: AiKeyLimits;
	policy?: AiGatewayPolicy;
	spentTokensToday: number;
	spentTokensMonth: number;
	spentRequestsToday: number;
}

export type AuthResult =
	| { ok: true; caller: AuthenticatedCaller }
	| { ok: false; status: number; code: string; message: string };

const DEFAULT_WORKLOAD_LIMITS: AiKeyLimits = aiKeyLimitsSchema.parse({});

export class GatewayAuthIndex {
	private readonly keysBySha256 = new Map<string, AiGatewayKey>();
	private readonly keysByB64Url = new Map<string, AiGatewayKey>();
	private readonly jwksByKid = new Map<string, Record<string, unknown>>();
	private readonly allJwks: Array<Record<string, unknown>> = [];
	private readonly cryptoKeyCache = new Map<string, KeyObject>();

	constructor(state: AiGatewayDesired) {
		for (const key of state.keys) {
			if (key.hashScheme === 'better-auth') this.keysByB64Url.set(key.hash, key);
			else this.keysBySha256.set(key.hash, key);
		}
		for (const jwk of state.jwks) {
			this.allJwks.push(jwk);
			if (typeof jwk.kid === 'string') this.jwksByKid.set(jwk.kid, jwk);
		}
	}

	async authenticate(req: Request, clientIp: string | null, now = Date.now()): Promise<AuthResult> {
		const header = req.headers.get('authorization');
		if (!header || !header.startsWith('Bearer ')) {
			return {
				ok: false,
				status: 401,
				code: 'invalid_api_key',
				message: 'Missing Authorization: Bearer <key> header.',
			};
		}
		const token = header.slice(7).trim();
		if (!token) {
			return { ok: false, status: 401, code: 'invalid_api_key', message: 'Empty bearer token.' };
		}

		// 1. Workload identity ES256 JWT (3 dot-separated base64url segments).
		if (token.split('.').length === 3 && !token.startsWith('yoal_')) {
			return this.verifyWorkloadJwt(token, now);
		}

		// 2. IAM `yoal_ai_` key lookup by SHA-256 (zero control-plane round trip).
		// One digest per request; the base64url form is only derived when a better-auth key exists
		// and the hex lookup missed (hex has priority, so the result is unchanged).
		const digest = createHash('sha256').update(token).digest();
		const key =
			this.keysBySha256.get(digest.toString('hex')) ??
			(this.keysByB64Url.size > 0 ? this.keysByB64Url.get(digest.toString('base64url')) : undefined);
		if (!key) {
			return { ok: false, status: 401, code: 'invalid_api_key', message: 'Invalid or revoked AI API key.' };
		}
		if (key.expiresAt !== null && key.expiresAt <= now) {
			return { ok: false, status: 401, code: 'expired_api_key', message: 'AI API key has expired.' };
		}
		if (key.allowedCidrs.length > 0 && (!clientIp || !ipInCidrs(clientIp, key.allowedCidrs))) {
			return {
				ok: false,
				status: 403,
				code: 'ip_not_allowed',
				message: 'Caller IP is outside this AI key CIDR allowlist.',
			};
		}

		return {
			ok: true,
			caller: {
				kind: 'key',
				orgId: key.orgId,
				projectId: key.projectId,
				keyId: key.id,
				models: key.models,
				limits: key.limits,
				...(key.policy ? { policy: key.policy } : {}),
				spentTokensToday: key.spentTokensToday,
				spentTokensMonth: key.spentTokensMonth,
				spentRequestsToday: key.spentRequestsToday,
			},
		};
	}

	private async verifyWorkloadJwt(token: string, now: number): Promise<AuthResult> {
		const parts = token.split('.');
		if (parts.length !== 3) {
			return { ok: false, status: 401, code: 'invalid_token', message: 'Malformed JWT.' };
		}
		const [hB64, pB64, sB64] = parts as [string, string, string];
		let header: { alg?: string; kid?: string };
		let payload: {
			aud?: string | string[];
			exp?: number;
			nbf?: number;
			org_id?: string;
			orgId?: string;
			project_id?: string;
			projectId?: string;
			sub?: string;
		};
		try {
			header = JSON.parse(Buffer.from(hB64, 'base64url').toString('utf8'));
			payload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
		} catch {
			return { ok: false, status: 401, code: 'invalid_token', message: 'Malformed JWT JSON.' };
		}
		if (header.alg !== 'ES256') {
			return { ok: false, status: 401, code: 'invalid_token', message: 'Unsupported JWT alg (ES256 required).' };
		}

		const audList = Array.isArray(payload.aud) ? payload.aud : payload.aud ? [payload.aud] : [];
		if (!audList.includes(AI_WORKLOAD_JWT_AUDIENCE)) {
			return {
				ok: false,
				status: 403,
				code: 'invalid_audience',
				message: `Workload JWT audience must include "${AI_WORKLOAD_JWT_AUDIENCE}".`,
			};
		}

		const nowSec = Math.floor(now / 1000);
		if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
			return { ok: false, status: 401, code: 'expired_token', message: 'Workload JWT has expired.' };
		}
		if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 30) {
			return { ok: false, status: 401, code: 'invalid_token', message: 'Workload JWT is not yet valid.' };
		}

		const candidates =
			header.kid && this.jwksByKid.has(header.kid) ? [this.jwksByKid.get(header.kid)!] : this.allJwks;
		if (candidates.length === 0) {
			return { ok: false, status: 401, code: 'invalid_token', message: 'No signing keys available to verify JWT.' };
		}

		const signingInput = new TextEncoder().encode(`${hB64}.${pB64}`);
		const sigBytes = new Uint8Array(Buffer.from(sB64, 'base64url'));
		let verified = false;
		for (const jwk of candidates) {
			const key = this.importJwk(jwk);
			if (!key) continue;
			const ok = cryptoVerify('sha256', signingInput, { key, dsaEncoding: 'ieee-p1363' }, sigBytes);
			if (ok) {
				verified = true;
				break;
			}
		}
		if (!verified) {
			return { ok: false, status: 401, code: 'invalid_token', message: 'Invalid workload JWT signature.' };
		}

		const orgId = payload.org_id ?? payload.orgId;
		if (!orgId) {
			return { ok: false, status: 401, code: 'invalid_token', message: 'Workload JWT missing org_id claim.' };
		}

		return {
			ok: true,
			caller: {
				kind: 'workload-jwt',
				orgId,
				projectId: payload.project_id ?? payload.projectId ?? null,
				keyId: null,
				models: ['*'],
				limits: DEFAULT_WORKLOAD_LIMITS,
				spentTokensToday: 0,
				spentTokensMonth: 0,
				spentRequestsToday: 0,
			},
		};
	}

	private importJwk(jwk: Record<string, unknown>): KeyObject | null {
		const cacheKey = typeof jwk.kid === 'string' ? jwk.kid : JSON.stringify(jwk);
		const cached = this.cryptoKeyCache.get(cacheKey);
		if (cached) return cached;
		try {
			const imported = createPublicKey({
				key: jwk as unknown as Parameters<typeof createPublicKey>[0] extends { key: infer K } ? K : never,
				format: 'jwk',
			});
			this.cryptoKeyCache.set(cacheKey, imported);
			return imported;
		} catch {
			return null;
		}
	}
}

/** Check whether a route matches a key's allowed model pattern list (`*`, `yoal/*`, `<org>/<name>`). */
export function isModelAllowed(
	patterns: readonly string[],
	routeName: string,
	shortName: string,
): boolean {
	for (const pat of patterns) {
		if (pat === '*' || pat === routeName || pat === shortName) return true;
		if (pat.endsWith('/*')) {
			const prefix = pat.slice(0, -1);
			if (routeName.startsWith(prefix)) return true;
		}
	}
	return false;
}

function parseIpv4(ip: string): number | null {
	const clean = ip.startsWith('::ffff:') ? ip.slice(7) : ip;
	const parts = clean.split('.');
	if (parts.length !== 4) return null;
	let out = 0;
	for (const part of parts) {
		const n = Number(part);
		if (!Number.isInteger(n) || n < 0 || n > 255) return null;
		out = (out << 8) | n;
	}
	return out >>> 0;
}

export function ipInCidrs(ip: string, cidrs: readonly string[]): boolean {
	const ipNum = parseIpv4(ip);
	if (ipNum === null) return false;
	for (const cidr of cidrs) {
		const [net, bitsStr] = cidr.split('/');
		const netNum = parseIpv4(net ?? '');
		const bits = bitsStr === undefined ? 32 : Number(bitsStr);
		if (netNum === null || !Number.isInteger(bits) || bits < 0 || bits > 32) continue;
		const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
		if ((ipNum & mask) === (netNum & mask)) return true;
	}
	return false;
}
