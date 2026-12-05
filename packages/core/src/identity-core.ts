/**
 * Minimal core slice for `apps/identity` (`yoal-identity.service`, docs/IAM.md §11.2).
 *
 * The standalone identity daemon only serves user-pool discovery, JWKS, OIDC/hosted auth flows,
 * and sealed secret storage. Constructing the full 100+ service `createCore()` pulled ~5.4 MiB
 * of unrelated control-plane services (Pipelines, Kubernetes, Blueprints, Backups, Telemetry,
 * Alerts, etc.) into the `yoal-agent` binary and instantiated all of them at boot.
 *
 * `IdentityCore` is a structural supertype of `Core`, so callers and tests that pass a full
 * `Core` remain 100% compatible.
 */
import type { Database } from 'bun:sqlite';
import type { YoalDb } from '@yoal/db';
import type { CoreConfig } from './config.ts';
import type { CoreContext } from './context.ts';
import { SigningKeyService } from './iam/keys.ts';
import { SecretService } from './secrets.ts';
import { UserPoolEngineService, createUserPoolMailer, type UserPoolMailer } from './user-pool-engine.ts';
import { UserPoolService } from './user-pools.ts';

export { CoreError } from './errors.ts';
export { LocalObjectStore } from './object-store.ts';
export { randomToken, safeEqual } from './util.ts';
export type { CoreConfig } from './config.ts';
export type { UserPoolMailer } from './user-pool-engine.ts';

export interface IdentityCore {
	ctx: {
		secrets: SecretService;
		userPoolMail?: UserPoolMailer;
	};
	signingKeys: SigningKeyService;
	userPools: UserPoolService;
	userPoolEngine: UserPoolEngineService;
}

export function createIdentityCore(options: {
	db: YoalDb;
	sqlite: Database;
	config: CoreConfig;
}): IdentityCore {
	const ctx = {
		db: options.db,
		sqlite: options.sqlite,
		config: options.config,
		objectStore: options.config.objectStore,
		arbiter: null,
		notifiers: [],
		now: options.config.now ?? (() => Date.now()),
	} as unknown as CoreContext;

	ctx.secrets = new SecretService(ctx);
	ctx.signingKeys = new SigningKeyService(ctx);
	ctx.userPools = new UserPoolService(ctx);
	ctx.userPoolEngine = new UserPoolEngineService(ctx);
	ctx.userPoolMail = createUserPoolMailer(ctx);

	return {
		ctx,
		signingKeys: ctx.signingKeys,
		userPools: ctx.userPools,
		userPoolEngine: ctx.userPoolEngine,
	};
}
