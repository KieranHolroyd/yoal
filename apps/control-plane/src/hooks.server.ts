import { building } from '$app/env';
import { svelteKitHandler } from 'better-auth/svelte-kit';
import { getMigrations } from 'better-auth/db/migration';
import type { RequestEvent } from '@sveltejs/kit';
import type { Handle, HandleServerError, ServerInit } from '@sveltejs/kit/hooks';
import { auth, backfillApiKeyRateLimits, ensurePlatformAdmin } from '#lib/server/auth.js';
import { contentDomain, platformOrigin } from '#lib/server/config.js';
import { featureEnabled, reconcilePlatformDomains, startFailoverLoop } from '@yoal/core';
import { ipInCidr, isHumanPrincipal } from '@yoal/contracts';
import { isAuthenticatedApi, USER_POOL_PUBLIC_API } from '#lib/server/api-auth.js';
import { finalizeApiResponse, requestIdFor } from '#lib/server/api-envelope.js';
import { checkCsrf } from '#lib/server/csrf.js';
import { noteAuthRateLimit } from '#lib/server/auth-rate-limits.js';
import { hashRequestIp } from '#lib/server/password-reset.js';
import { isSelfUpdateRequest } from '#lib/server/self-update-request.js';
import { isControlStandby, sqlite } from '#lib/server/db.js';
import { HA_MODE_OFF_MESSAGE, haModeGate } from '#lib/server/ha-mode.js';
import { apiError } from '#lib/server/api.js';
import { needsSetup, setupUrl } from '#lib/server/setup.js';
import { currentSetupToken } from '#lib/server/setup-token.js';
import { core } from '#lib/server/core.js';
import { initInbox } from '#lib/server/inbox.js';
import { isDevContentHost, serveDevContent } from '#lib/server/dev-content.js';
import { principalFromRequest, principalFromSession } from '#lib/server/principal.js';
import { enforceOwnerSecondFactor, userHasSecondFactor } from '#lib/server/second-factor.js';
import { isExemptBeforeSecondFactor, secondFactorState } from '#lib/server/second-factor-policy.js';
import { requireSsoRefusalForUser, signInRefusalForUser } from '#lib/server/sso-enforcement.js';
import { syncSsoProviders } from '#lib/server/sso-sync.js';
import {
	reportBackgroundError,
	reportErrorResponse,
	reportRequestError,
	setServerErrorForwarder,
	setServerErrorSink,
	withErrorContext,
} from '#lib/server/server-errors.js';
import { forwardServerError, reconfigureSentry } from '#lib/server/sentry.js';
import { platformVersion } from '#lib/server/version.js';

// Errors → Server errors records into the core's store from here on (docs/SERVER-ERRORS.md).
setServerErrorSink(core.serverErrors);
// Optional Sentry forwarding reads its destination from the same settings (docs/SERVER-ERRORS.md §6).
setServerErrorForwarder(forwardServerError);

/**
 * Apply Better Auth's schema on boot.
 * TODO(release): replace with forward-only Drizzle migrations run by the updater after a
 * SQLite snapshot (DESIGN §12); auto-migrate is only acceptable during the build phase.
 */
export const init: ServerInit = async () => {
	if (building) return;
	// Once @sveltejs/adapter-bun has finished draining in-flight HTTP requests on SIGTERM/SIGINT
	// it emits `sveltekit:shutdown` without calling process.exit(). Close SQLite cleanly and exit
	// immediately instead of letting idle sockets/handles stall `systemctl stop` for 6–8 seconds.
	const globalShutdown = globalThis as typeof globalThis & { __yoalShutdownHooked?: boolean };
	if (!globalShutdown.__yoalShutdownHooked) {
		globalShutdown.__yoalShutdownHooked = true;
		(process as unknown as { on(event: string, listener: () => void): void }).on('sveltekit:shutdown', () => {
			try {
				// Page openings counted since the last sweep (D527); never from a node that lost the lease.
				if (!isControlStandby && core.controlPlane.mayActAsPrimary()) core.pageOpenings.flush();
			} catch {
				// Best effort.
			}
			try {
				sqlite.close(false);
			} catch {
				// Best effort.
			}
			process.exit(0);
		});
	}
	// CONTROL-STANDBY-BUILD P2: a warm standby opened `yoal.db` read-only while `yoal-control-follow`
	// streams frames from Litestream. Skip all schema migrations, settings writes and background
	// loops — start only the W9 lease/readiness loop so `/readyz` reports live standby status.
	// When that loop wins the lease (D303) it asks the root helper to stop the follower, set
	// YOAL_CONTROL_ROLE=primary and restart this unit; the restarted process takes the path below.
	if (isControlStandby) {
		if (featureEnabled(core.ctx.config, 'CONTROL_STANDBY')) {
			void core.controlPlane.start().catch((error) => {
				reportBackgroundError('control-standby', error);
			});
		}
		console.info('[control-standby] running read-only following yoal-control-follow.service');
		return;
	}

	// Better Auth's schema only changes across platform releases. Skip the 30+ table PRAGMA
	// introspection diff on subsequent boots of the same production release (e.g. standby -> primary).
	const schemaStamp =
		process.env.NODE_ENV === 'production' && platformVersion !== '0.0.0-unknown' ? platformVersion : null;
	const appliedAuthSchema = schemaStamp
		? sqlite
				.query<{ value: string }, [string]>('SELECT value FROM settings WHERE key = ?')
				.get('better_auth_schema_version')?.value
		: null;
	if (!schemaStamp || appliedAuthSchema !== schemaStamp) {
		const { runMigrations } = await getMigrations(auth.options);
		await runMigrations();
		if (schemaStamp) {
			sqlite.run(
				'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
				['better_auth_schema_version', schemaStamp, Date.now()],
			);
		}
	}
	const syncedProviders = syncSsoProviders();
	if (syncedProviders > 0) console.info(`[sso] synced ${syncedProviders} provider(s) to Better Auth`);
	const lifted = backfillApiKeyRateLimits();
	if (lifted > 0) console.info(`[auth] raised rate limit on ${lifted} API key(s)`);
	const promoted = ensurePlatformAdmin();
	if (promoted) console.info(`[auth] made the bootstrap user ${promoted} the platform admin`);
	// Sentry is optional and configured from the dashboard; initialise it from whatever is saved.
	await reconfigureSentry();
	// A fresh install: say where to finish setup on every boot until an owner exists, so the link
	// is always one `journalctl -u yoal-control-plane | grep setup` away (D102).
	if (needsSetup(sqlite)) {
		const { token, file } = currentSetupToken();
		console.info(`[setup] No owner account yet. Finish setup at ${setupUrl(platformOrigin, token)} (token: ${file})`);
	}

	// System → Web address & HTTPS restarts us with new domains: move stored hosts and re-push routes (D105).
	try {
		const domains = reconcilePlatformDomains(sqlite, { platformOrigin, contentDomain });
		if (domains.changed)
			console.info(
				`[domains] now ${platformOrigin}, sites at *.${contentDomain}` +
					(domains.previousContentDomain !== contentDomain
						? ` (moved ${domains.previews} preview and ${domains.storage} storage host(s) from ${domains.previousContentDomain})`
						: ''),
			);
	} catch (error) {
		console.error('[domains] could not reconcile stored hosts:', error);
	}

	// Control-plane HA (W9). The lease loop is the only process allowed to decide the role; with
	// `CONTROL_STANDBY` off it does nothing. It starts before the update-slot return below, because
	// a W9 standby must take the lease if the primary dies even when YOAL_STANDBY is set for the
	// updater's slot.
	if (featureEnabled(core.ctx.config, 'CONTROL_STANDBY')) {
		void core.controlPlane.start().catch((error) => {
			reportBackgroundError('control-standby', error);
		});
	}
	// The notification centre (docs/NOTIFICATIONS.md §5): delivery and notices everywhere; its host
	// mirrors write only on a confirmed primary, like every other background writer.
	initInbox(() => process.env.YOAL_STANDBY !== '1' && core.controlPlane.mayActAsPrimary());
	// The updater's slot: serve requests only. Background writers are gated per tick below anyway.
	if (process.env.YOAL_STANDBY === '1') {
		console.info('[standby] serving requests only; background work stays with the primary');
		return;
	}

	// One maintenance loop per process (HMR can call init more than once).
	// Every writer below runs only while this node is a confirmed primary. The role is re-read on
	// each tick, so an ex-primary that lost the lease stops without a restart. A standby process
	// (read-only, returned above) never reaches this: once it wins the lease the root helper
	// restarts it as primary (D303), and the restarted process resumes the lease it holds and
	// starts these loops. With CONTROL_STANDBY off this is always true (today's behaviour).
	const mayAct = () => core.controlPlane.mayActAsPrimary();
	const global = globalThis as typeof globalThis & { __yoalMaintenance?: ReturnType<typeof setInterval> };
	if (!global.__yoalMaintenance) {
		// HA-FAST H42 (D305): a slow sweep is never started twice.
		let maintenanceBusy = false;
		global.__yoalMaintenance = setInterval(() => {
			if (!mayAct() || maintenanceBusy) return;
			maintenanceBusy = true;
			void core.maintenance
				.run()
				.catch((error) => reportBackgroundError('maintenance', error))
				.finally(() => {
					maintenanceBusy = false;
				});
		}, 60_000);
		global.__yoalMaintenance.unref?.();
		// The failover controller (docs/CLUSTERING.md §8.3): ticks every `controlPlane.renewSeconds`
		// under its lease, so only one primary ever moves copies or starts a database failover.
		// A standby returned above and never takes the lease. Errors are logged at most once a minute.
		let lastFailoverError = 0;
		// Read-replica promotion (C7) as the controller's automatic database path. Opt-in on top of
		// `failover.enabled`, and refused while database self-fencing is not active (HA-PLAN F1):
		// without it a partitioned primary keeps taking writes. Otherwise a lost primary is a
		// manual event and an alert.
		const autoPromotion = core.databaseReplicas.installAutoPromotion();
		if (!autoPromotion.installed && featureEnabled(core.ctx.config, 'DB_AUTO_PROMOTE'))
			console.warn(`[failover] YOAL_FEATURE_DB_AUTO_PROMOTE is set but ignored: ${autoPromotion.reason}`);
		// The failover controller starts once this node is actually primary (or immediately when HA
		// is off), so a passive standby never races the holder for its lease.
		const startFailover = () => {
			if (!mayAct()) {
				setTimeout(startFailover, 5_000).unref?.();
				return;
			}
		startFailoverLoop(core.failover, {
			onError: (error) => {
				if (Date.now() - lastFailoverError < 60_000) return;
				lastFailoverError = Date.now();
				reportBackgroundError('failover', error);
			},
		});
		};
		startFailover();
		// Metric alert rules (docs/ALERTS.md): each rule has its own interval (≥ 1 min); this
		// tick only picks up the ones that are due, so a rule runs at most ~20 s late.
		setInterval(() => {
			if (!mayAct()) return;
			void core.alerts.evaluateDue().catch((error) => reportBackgroundError('alerts', error));
		}, 20_000).unref?.();
		// Jobs (plan 09): fire due crons every 10 s so a run starts close to its minute; the
		// 60 s maintenance sweep also fires them, and a conditional update keeps each fire single.
		setInterval(() => {
			if (!mayAct()) return;
			try {
				core.jobs.scheduleDue();
			} catch (error) {
				reportBackgroundError('jobs', error);
			}
		}, 10_000).unref?.();
		// Direct uploads (D521): DNS-only records follow the registry, public S3 and the wildcard's
		// addresses. A settings read per tick; the DNS API is only called when something changed.
		setInterval(() => {
			if (!mayAct()) return;
			void core.directUploads.tick().catch((error) => reportBackgroundError('direct-uploads', error));
		}, 10_000).unref?.();
		// Cron (docs/CRON.md §4): fire due schedules, start queued runs and settle node-task runs
		// every 5 s. A claim on `next_run_at` keeps each occurrence single across control planes;
		// HTTP runs continue in the background and never overlap a tick.
		setInterval(() => {
			if (!mayAct()) return;
			try {
				core.cron.tick();
			} catch (error) {
				reportBackgroundError('cron', error);
			}
		}, 5_000).unref?.();
		// AI batch jobs and upload checks (docs/AI.md §9.4): start queued work in the free slots. The
		// queues are only read after something was queued or finished, and once a minute.
		setInterval(() => {
			if (!mayAct()) return;
			try {
				core.ai.work.tick();
			} catch (error) {
				reportBackgroundError('ai-work', error);
			}
		}, 2_000).unref?.();
		// Log drains (DESIGN §8): ship new lines every 5 s. A drain is leased while it is delivered
		// and a tick that is still running skips the next, so a slow receiver never overlaps itself.
		setInterval(() => {
			if (!mayAct()) return;
			void core.logDrains.deliverDue().catch((error) => reportBackgroundError('log-drains', error));
		}, 5_000).unref?.();
		// Logs Explorer search index (docs/LOGS.md §4.2): copy new hot-tail lines into ClickHouse
		// every 5 s. Fail-open (an outage only stalls the cursors) and a running pass skips the next.
		setInterval(() => {
			const indexer = core.ctx.logIndexer;
			if (!indexer || !mayAct()) return;
			void indexer.tick().catch((error) => reportBackgroundError('log-index', error));
		}, 5_000).unref?.();
		// Flows (docs/FLOWS.md): signals and starts advance runs at once; this loop handles retries
		// after backoff, wait timeouts and cancels requested while another process held the run.
		setInterval(() => {
			if (!mayAct()) return;
			try {
				void core.flows.drive().settled.catch((error) => reportBackgroundError('flows', error));
			} catch (error) {
				reportBackgroundError('flows', error);
			}
		}, 5_000).unref?.();
		// Node offline drills (D235): note the offline mark and fail a drill whose node never came back.
		setInterval(() => {
			if (!mayAct()) return;
			try {
				core.nodeDrills.tick();
			} catch (error) {
				reportBackgroundError('node-drills', error);
			}
		}, 5_000).unref?.();
		// Database members (W9-SPEC §5.5): the 30 s downgrade must not wait for the 60 s sweep. This
		// is the primary control plane's 5 s tick; a standby returned above and never runs it.
		let membersBusy = false;
		setInterval(() => {
			if (membersBusy) return;
			membersBusy = true;
			// HA-FAST H36 (D299): a pending promotion whose old node went silent advances here,
			// not on the 60 s sweep. Same decision as maintenance; only checked more often.
			try {
				core.databaseReplicas.tick();
			} catch (error) {
				reportBackgroundError('database-replicas', error);
			}
			void core.databaseMembers
				.tick()
				.catch((error) => reportBackgroundError('database-members', error))
				.finally(() => {
					membersBusy = false;
				});
		}, 5_000).unref?.();
		// Failover drills (H43, D306): start the promotion once the commit probe answered, finish the
		// drill once the count answered, and end one whose probe or count never answered.
		let drillsBusy = false;
		setInterval(() => {
			if (drillsBusy || !mayAct()) return;
			drillsBusy = true;
			void core.failoverPolicies
				.tickDrills()
				.catch((error) => reportBackgroundError('failover-drills', error))
				.finally(() => {
					drillsBusy = false;
				});
		}, 5_000).unref?.();
		// Region promotion (HA-PLAN H26, W13): advance an open promotion as its database steps finish,
		// and take over one whose runner died once its lease expires. Nothing runs with REGIONS off.
		let regionsBusy = false;
		setInterval(() => {
			if (regionsBusy || !mayAct() || !core.regions.enabled()) return;
			regionsBusy = true;
			void core.regions
				.tick()
				.catch((error) => reportBackgroundError('regions', error))
				.finally(() => {
					regionsBusy = false;
				});
		}, 5_000).unref?.();
		// Pick up mass operations whose runner died with the previous process (docs/OPERATIONS.md §2.2).
		setTimeout(() => {
			if (!mayAct()) return;
			try {
				const resumed = core.operations.resume();
				if (resumed.length) console.info(`[operations] resumed ${resumed.length} operation(s)`);
			} catch (error) {
				reportBackgroundError('operations', error);
			}
		}, 65_000).unref?.();
	}
};

/**
 * Every request runs inside an error context (Errors → Server errors, docs/SERVER-ERRORS.md):
 * exceptions are recorded by `handleError` and the REST API's `errorResponse`, and a 5xx answered
 * without one is recorded here as a bare response.
 */
export const handle: Handle = ({ event, resolve }) => {
	// Every response carries `x-request-id`; `/api/v1` errors also carry it in the body (D340).
	const requestId = requestIdFor(event.request);
	return withErrorContext(
		event,
		async () => {
			try {
				const response = await handleRequest({ event, resolve });
				if (response.status >= 500) reportErrorResponse(event, response);
				// D483: a sign-in, magic-link, two-factor or reset limit tripped. Logged with a hashed IP.
				if (response.status === 429)
					noteAuthRateLimit(event.url.pathname, response.status, hashRequestIp(event.request) ?? 'unknown');
				return await finalizeApiResponse(response, {
					pathname: event.url.pathname,
					requestId,
					method: event.request.method,
				});
			} catch (error) {
				// `resolve` turns load and endpoint errors into responses; only our own hook code lands here.
				reportRequestError(error, { event });
				throw error;
			}
		},
		requestId,
	);
};

/**
 * Unexpected errors in loads, actions and endpoints, recorded with their request. App errors
 * (`error(…)`), framework errors (404s) and validation errors are expected and left alone. The
 * issue id becomes the error page's reference so an admin can find it in Errors → Server errors.
 */
export const handleError: HandleServerError = (caught) => {
	if (caught.kind !== 'unknown') return;
	const { error, event } = caught;
	console.error(`[${event.request.method} ${event.route.id ?? event.url.pathname}]`, error);
	const errorId = reportRequestError(error, { event, status: 500 });
	return errorId ? { errorId } : undefined;
};

/**
 * Public user-pool endpoints: OIDC discovery/JWKS and the OAuth code flow. They authenticate with
 * a client secret, PKCE or the pool's own bearer token, never the platform session (IAM.md §11.2).
 */
const USER_POOL_OAUTH_API = /^\/api\/v1\/user-pools\/[^/]+\/oauth\//;

const handleRequest: Handle = async ({ event, resolve }) => {
	// Dev server only: serve `<slug>.localhost` content hosts straight from the local object store
	// instead of requiring the agent + Caddy. Production never reaches this branch.
	if (isDevContentHost(event.url.hostname)) return serveDevContent(event);

	// Control-plane HA (W9-SPEC §4.4): an agent request, or any write, is served only by a confirmed
	// primary. A standby or fenced node answers 503 with `x-yoal-role`/`x-yoal-epoch` so agents keep
	// their cached desired state (I11) and never receive authority from a node that lost it. A
	// standby whose lease still names itself may check for and queue a self-update, so a release can
	// repair it.
	const controlGate = core.controlPlane.writeGate(event.request.method, event.url.pathname);
	if (controlGate && !(isSelfUpdateRequest(event.request.method, event.url) && core.controlPlane.acceptsSelfUpdate()))
		return withFrameProtection(
			Response.json(
				{ error: 'control_plane_not_primary', reason: controlGate.reason },
				{ status: controlGate.status, headers: controlGate.headers },
			),
		);

	// HA mode off (D519): HA's REST endpoints and pages are refused, so a single-host install never
	// reaches them. The switch is on System → Server networking.
	const haGate = haModeGate(event.url.pathname, core.ctx.cluster.haModeEnabled());
	if (haGate?.kind === 'api') return withFrameProtection(apiError(409, 'ha_mode_off', HA_MODE_OFF_MESSAGE));
	if (haGate?.kind === 'page') return withFrameProtection(new Response(null, { status: 303, headers: { location: haGate.location } }));

	// Hosted user-pool pages are the pool's own sign-in surface. They use a per-pool cookie and
	// must keep working when the platform is signed out or fails over, so the platform session,
	// its auth policy and second-factor gate do not apply. Our forms carry their own CSRF token.
	if (event.url.pathname.startsWith('/pool/')) {
		const csrf = checkCsrf(event.request, event.url, platformOrigin);
		if (!csrf.ok) return new Response(`Forbidden: ${csrf.reason}`, { status: 403 });
		return withFrameProtection(await svelteKitHandler({ event, resolve, auth, building }));
	}

	const csrf = USER_POOL_OAUTH_API.test(event.url.pathname)
		? { ok: true as const }
		: checkCsrf(event.request, event.url, platformOrigin);
	if (!csrf.ok) return new Response(`Forbidden: ${csrf.reason}`, { status: 403 });

	// The external prober authenticates in its handler with its own Bearer token. Requests without a
	// Cookie or x-api-key header (agent heartbeats, desired-state polls, telemetry/log batches,
	// health checks, Bearer API calls) can never hold a Better Auth session, so skip getSession().
	const tokenOnly = event.url.pathname === '/api/v1/ha/prober/report';
	const mayHaveSession =
		!tokenOnly && (event.request.headers.has('cookie') || event.request.headers.has('x-api-key'));
	const session = mayHaveSession ? await auth.api.getSession({ headers: event.request.headers }) : undefined;
	event.locals.user = session?.user;
	event.locals.session = session?.session;
	if (tokenOnly) {
		event.locals.principal = undefined;
	} else if (session?.user) {
		event.locals.principal = principalFromSession(session.user.id, event.request, {
			name: session.user.name ?? undefined,
			activeOrganizationId: session.session.activeOrganizationId,
			session: session.session,
		});
	} else if (event.request.headers.get('authorization')) {
		event.locals.principal = await principalFromRequest(event.request);
	}
	// A suspended or deleting org is read-only (docs/ORGANISATIONS.md O10a). The IAM engine already
	// refuses writes; narrowing the permission set too keeps the dashboard from offering them.
	const acting = event.locals.principal;
	if (acting && acting.kind !== 'system' && !core.orgs.isActive(acting.orgId))
		event.locals.principal = {
			...acting,
			permissions: new Set([...acting.permissions].filter((permission) => core.orgs.allowedWhileInactive(permission)))
		};

	// Org auth policy (IAM.md I21, §8.5): session maximum age, idle timeout, IP allowlist and the
	// allowed-methods / required-SSO rule. Sign-in methods are recorded on the session at creation;
	// this is the backstop that covers passkey, GitHub and SSO as well as password and magic link.
	const policyOrgId = event.locals.principal?.orgId ?? session?.session.activeOrganizationId ?? undefined;
	const policy = policyOrgId ? core.authPolicy.forOrg(policyOrgId) : null;
	if (session && event.locals.principal) {
		const rejection = enforceSessionPolicy(event, session, policyOrgId, policy);
		if (rejection) return withFrameProtection(rejection);
	}

	// The org IP allowlist also binds a person's API keys and MCP tokens (IAM.md §8.5); service-account
	// keys have their own CIDR lists. A token has no session to delete, so it is answered 403 here.
	const tokenPrincipal = !session ? event.locals.principal : undefined;
	if (tokenPrincipal && isHumanPrincipal(tokenPrincipal) && policy && policy.ipAllowlist.length > 0) {
		const ip = clientIp(event.request);
		if (!ip || !policy.ipAllowlist.some((cidr) => ipInCidr(ip, cidr)))
			return withFrameProtection(
				Response.json(
					{ error: 'ip_not_allowed', message: 'Your network is not allowed by this organisation’s sign-in policy.' },
					{ status: 403 },
				),
			);
	}

	// The REST API is bearer/session authenticated throughout; answer 401 here, as JSON, so no handler
	// can turn a missing principal into a 500 (a `Response` thrown outside `route()` would).
	if (!event.locals.principal && isAuthenticatedApi(event.url.pathname))
		return withFrameProtection(
			Response.json({ error: 'unauthorized', message: 'Sign in or send a valid API key.' }, { status: 401 }),
		);

	// Second factor (D10 + IAM.md I21): owner sessions, and every session when the org policy says
	// so, must have proved a passkey or authenticator code before reaching anything beyond /two-factor.
	if (session && event.locals.principal && !USER_POOL_PUBLIC_API.test(event.url.pathname) && !isExemptBeforeSecondFactor(event.url.pathname)) {
		const requiresSecondFactor =
			(enforceOwnerSecondFactor && event.locals.principal.permissions.has('iam:manage-owners')) ||
			Boolean(policy?.require2fa);
		const state = secondFactorState({
			enforce: enforceOwnerSecondFactor,
			role: event.locals.principal.role,
			kind: event.locals.principal.kind,
			sessionFactor: (session.session as { secondFactor?: string | null }).secondFactor,
			// A session that already proved a factor is satisfied without the lookup (secondFactorState).
			hasFactor:
				requiresSecondFactor && !(session.session as { secondFactor?: string | null }).secondFactor && userHasSecondFactor(session.user.id),
			requireTwoFactor: Boolean(policy?.require2fa),
		});
		if (state !== 'satisfied') return withFrameProtection(secondFactorRequired(event));
	}

	const response = await svelteKitHandler({ event, resolve, auth, building });
	return withFrameProtection(response);
};

interface PolicySession {
	user: { id: string };
	session: {
		id: string;
		createdAt: Date | string;
		activeOrganizationId?: string | null;
		lastSeenAt?: number | null;
		signInMethod?: string | null;
	};
}

/**
 * Enforce the org auth policy against a live session. Returns a response when the session is
 * refused (and deletes the session row), or `undefined` to continue. `lastSeenAt` is written at
 * most once a minute, which is precise enough for an idle timeout and keeps writes off the hot path.
 */
function enforceSessionPolicy(
	event: RequestEvent,
	session: PolicySession,
	orgId: string | undefined,
	policy: ReturnType<typeof core.authPolicy.forOrg> | null,
): Response | undefined {
	if (!policy) return undefined;
	const now = Date.now();
	const createdAt = new Date(session.session.createdAt).getTime();
	const lastSeenAt = session.session.lastSeenAt ?? createdAt;

	if (policy.sessionMaxAge !== null && now - createdAt > policy.sessionMaxAge * 1000)
		return endPolicySession(event, session.session.id, 'session_expired', 'Your session reached its maximum age. Sign in again.');
	if (policy.idleTimeout !== null && now - lastSeenAt > policy.idleTimeout * 1000)
		return endPolicySession(event, session.session.id, 'session_idle', 'Your session timed out. Sign in again.');

	if (policy.ipAllowlist.length > 0) {
		const ip = clientIp(event.request);
		if (!ip || !policy.ipAllowlist.some((cidr) => ipInCidr(ip, cidr)))
			return endPolicySession(
				event,
				session.session.id,
				'ip_not_allowed',
				'Your network is not allowed by this organisation’s sign-in policy.',
			);
	}

	const method = session.session.signInMethod;
	if (method) {
		const refusal = signInRefusalForUser(session.user.id, method as Parameters<typeof signInRefusalForUser>[1]);
		if (refusal)
			return endPolicySession(event, session.session.id, 'sign_in_policy', refusal);
	} else {
		const refusal = requireSsoRefusalForUser(session.user.id);
		if (refusal) return endPolicySession(event, session.session.id, 'sign_in_policy', refusal);
	}

	if (now - lastSeenAt > 60_000) {
		sqlite.run('UPDATE session SET lastSeenAt = ? WHERE id = ?', [now, session.session.id]);
		session.session.lastSeenAt = now;
	}
	return undefined;
}

/** Delete the session and answer the request as signed out. Auth API calls continue so Better Auth
 *  can report the missing session itself rather than receiving an HTML redirect. */
function endPolicySession(
	event: RequestEvent,
	sessionId: string,
	code: string,
	message: string,
): Response | undefined {
	sqlite.run('DELETE FROM session WHERE id = ?', [sessionId]);
	event.locals.user = undefined;
	event.locals.session = undefined;
	event.locals.principal = undefined;
	if (event.url.pathname.startsWith('/api/auth/')) return undefined;

	const status = code === 'ip_not_allowed' || code === 'sign_in_policy' ? 403 : 401;
	if (isAuthenticatedApi(event.url.pathname))
		return Response.json({ error: code, message }, { status });
	if (event.request.method === 'GET' || event.request.method === 'HEAD') {
		const location = `/login?error=${code}`;
		if (event.isDataRequest)
			return Response.json({ type: 'redirect', location }, { headers: { 'cache-control': 'no-store' } });
		if ((event.request.headers.get('accept') ?? '').includes('text/html'))
			return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } });
	}
	return Response.json({ error: code, message }, { status });
}

/** The request's client address, before it is hashed for audit (same order as principal.ts). */
function clientIp(request: Request): string | undefined {
	return (
		request.headers.get('cf-connecting-ip') ??
		request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
		request.headers.get('x-real-ip') ??
		undefined
	);
}


/** Pages redirect to the challenge (and back afterwards); API calls get a JSON 403. */
function secondFactorRequired(event: RequestEvent): Response {
	const { request, url } = event;
	const isRead = request.method === 'GET' || request.method === 'HEAD';
	// SvelteKit has already stripped `/__data.json` from `url` for client-side navigation requests.
	const location = `/two-factor?redirect=${encodeURIComponent(`${url.pathname}${event.isDataRequest ? '' : url.search}`)}`;
	// Client-side navigation follows a redirect given in SvelteKit's own data format.
	if (isRead && event.isDataRequest)
		return Response.json({ type: 'redirect', location }, { headers: { 'cache-control': 'no-store' } });
	if (isRead && (request.headers.get('accept') ?? '').includes('text/html'))
		return new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store' } });
	return Response.json(
		{
			error: 'second_factor_required',
			message: 'Owners must verify a passkey or authenticator app first. Open /two-factor in the dashboard.',
		},
		{ status: 403 },
	);
}

/**
 * Nothing on the platform origin is meant to be framed. This stops clickjacking of the consent and
 * CLI-approval pages (an attacker-registered client could otherwise frame a pre-ticked consent).
 * The native database studio (D96) is a normal page, so it needs no exception.
 */
function withFrameProtection(response: Response): Response {
	try {
		applyFrameHeaders(response.headers);
		return response;
	} catch {
		// Immutable headers (e.g. a proxied fetch response): copy once so the headers can be set.
		const copy = new Response(response.body, response);
		applyFrameHeaders(copy.headers);
		return copy;
	}
}

function applyFrameHeaders(headers: Headers): void {
	const csp = headers.get('content-security-policy');
	// A route that explicitly allows same-origin framing (the dashboard's PDF preview) keeps it.
	const selfFramed = /frame-ancestors\s+'self'\s*(?:;|$)/i.test(csp ?? '');
	headers.set('x-frame-options', selfFramed ? 'SAMEORIGIN' : 'DENY');
	if (!csp?.includes('frame-ancestors')) {
		headers.set(
			'content-security-policy',
			csp ? `${csp}; frame-ancestors 'none'` : "frame-ancestors 'none'",
		);
	}
}
