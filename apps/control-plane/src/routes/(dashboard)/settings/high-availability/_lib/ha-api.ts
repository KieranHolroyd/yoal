import { browser } from '$app/env';
import type {
	HaDrillCatalogueView,
	HaDrillRunRequest,
	HaDrillRunView,
	HaInitAnswers,
	HaInitApplyView,
	HaInitPlanView,
	HaInitRequest,
	HaPlanesUpdate,
	HaPreflightReport,
	HaProfile,
	RegionsView
} from '@yoal/contracts';
import { HttpError, fetchJson } from '#lib/query.js';
import type { AttachmentMigrationResponse, CaStatusResponse } from './ha-types.js';

/**
 * Every request Settings → High availability makes for the guided setup, the drills and the admin
 * actions. Nothing else on the page calls these routes. Calls use the dashboard session cookie; a
 * platform admin's session passes the admin checks that refuse API keys.
 *
 * Routes (`apps/control-plane/src/routes/api/v1/ha/…`) and what each returns:
 * - `GET /preflight?profile=&steering=&certificates=`: `HaPreflightReport` (no `profile`: the
 *   install's own).
 * - `POST /init` `{ profile, answers, apply: false }`: `HaInitPlanView`; with `apply: true`,
 *   `HaInitApplyView`, or 409 with every blocker (platform admin only).
 * - `GET /drills/catalogue`: `HaDrillCatalogueView`.
 * - `POST /drills/run` `HaDrillRunRequest`: 201 `HaDrillRunView`; 409 for a lab-only scenario, a
 *   missing flag, the control-plane node without `includeControlNode` or a resource below its HA
 *   level; 422 without the typed confirmation; 403 for a destructive scenario without a platform
 *   admin; 404 for an unknown resource.
 * - `GET /drills/runs?limit=`: `{ runs: HaDrillRunView[] }`, newest first.
 * - `GET /ca`, `POST /ca/rotate` (platform admin; 409 while a node is on the previous CA).
 * - `GET /attachments/migrate` (dry run), `POST /attachments/migrate` `{ apply: true, projects }`
 *   (platform admin). The server reads an absent `projects` as every app and refuses an empty list
 *   (422), so apply always sends the slugs of the dry run the admin confirmed, and never an empty
 *   list; a 422 that still comes back is shown with the server's message.
 * - `GET /regions`: `RegionsView` (lane A, W13), read-only; it answers `enabled: false` while
 *   `REGIONS` is off. Promotion is `POST /regions/:region/promote`, which this page never calls.
 *
 * Every route here exists, so a 404 is a real "not found" (an unknown node, say) and shows the
 * server's message; only a 501 (a service that is not built) reads as "not available yet".
 *
 * **Development preview.** In `vite dev`, adding `?ha-fixtures` (or `?ha-fixtures=ready`, `=flags`)
 * to the page URL answers every call from `ha-fixtures.ts`, so each step can be seen without a
 * fleet. Every fixture path sits behind `import.meta.env.DEV`, which a production build replaces
 * with `false`: the branch and the dynamic import are dropped, so the fixtures are not in the
 * bundle and can never render.
 */

export const haKeys = {
	preflight: ['ha-setup', 'preflight'] as const,
	plan: (target: HaInitTarget, answers: HaInitAnswers) =>
		['ha-setup', 'plan', target, answers] as const,
	catalogue: ['ha-setup', 'drill-catalogue'] as const,
	drillRuns: ['ha-setup', 'drill-runs'] as const,
	regions: ['ha-setup', 'regions'] as const,
	ca: ['ha-setup', 'ca'] as const,
	migration: ['ha-setup', 'migration'] as const
};

export type HaInitTarget = { profile?: HaProfile; planes?: HaPlanesUpdate };

/** The service behind the route is not built on this control plane (501). */
export class NotAvailableError extends HttpError {
	constructor(status: number, message: string) {
		super(status, message);
		this.name = 'NotAvailableError';
	}
}

interface CallInit extends RequestInit {
	fallback: string;
}

async function call<T>(url: string, rest: CallInit): Promise<T> {
	try {
		return await fetchJson<T>(url, {
			cache: 'no-store',
			...rest,
			headers: rest.body ? { 'content-type': 'application/json' } : undefined
		});
	} catch (error) {
		if (error instanceof HttpError && error.status === 501)
			throw new NotAvailableError(
				error.status,
				`Not available on this control plane yet (${error.status}).`
			);
		throw error;
	}
}

const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

/** The `?ha-fixtures` preview mode, in development only; always null in a production build. */
function fixtureMode(): string | null {
	if (!import.meta.env.DEV || !browser) return null;
	const value = new URLSearchParams(window.location.search).get('ha-fixtures');
	return value === null ? null : value || 'failing';
}

async function fixtures() {
	if (!import.meta.env.DEV) throw new Error('Fixtures exist only in development.');
	return import('./ha-fixtures.js');
}

// ------------------------------------------------------------------ preflight and ha init

/** `GET /api/v1/ha/preflight`: every check, against `profile` or the install's own profile. */
export async function loadPreflight(
	profile?: HaProfile,
	signal?: AbortSignal
): Promise<HaPreflightReport> {
	if (import.meta.env.DEV && fixtureMode()) {
		const f = await fixtures();
		return f.planView(profile ?? 'ha', { checks: f.failingChecks(profile ?? 'ha') }).preflight;
	}
	const query = profile ? `?profile=${encodeURIComponent(profile)}` : '';
	return call<HaPreflightReport>(`/api/v1/ha/preflight${query}`, {
		signal,
		fallback: 'Could not run the preflight'
	});
}

/** The `POST /api/v1/ha/init` body: accepts either `planes` or legacy `profile`. */
export function initRequest(
	target: HaProfile | HaInitTarget,
	answers: HaInitAnswers,
	apply: boolean
): HaInitRequest {
	if (typeof target === 'string') return { profile: target, answers, apply };
	return {
		...(target.planes ? { planes: target.planes } : { profile: target.profile ?? 'ha' }),
		answers,
		apply
	};
}

export async function planInit(
	target: HaProfile | HaInitTarget,
	answers: HaInitAnswers,
	signal?: AbortSignal
): Promise<HaInitPlanView> {
	const req = initRequest(target, answers, false);
	if (import.meta.env.DEV) {
		const mode = fixtureMode();
		if (mode) {
			const f = await fixtures();
			const profile = req.planes?.workloads ?? req.profile ?? 'ha';
			return f.planView(profile, {
				planes: req.planes,
				answers,
				checks:
					profile === 'single' || mode === 'ready' || mode === 'flags'
						? undefined
						: f.failingChecks(profile),
				flagsSet: mode !== 'flags'
			});
		}
	}
	return call<HaInitPlanView>('/api/v1/ha/init', {
		...post(req),
		signal,
		fallback: 'Could not plan high availability'
	});
}

export async function applyInit(
	target: HaProfile | HaInitTarget,
	answers: HaInitAnswers
): Promise<HaInitApplyView> {
	const req = initRequest(target, answers, true);
	if (import.meta.env.DEV && fixtureMode()) {
		const profile = req.planes?.workloads ?? req.profile ?? 'ha';
		const view = (await fixtures()).planView(profile, { planes: req.planes, answers });
		return {
			profile: view.plan.profile,
			planes: view.plan.planes,
			applied: view.settingsToChange,
			auditId: 'aud_fixture'
		};
	}
	return call<HaInitApplyView>('/api/v1/ha/init', {
		...post(req),
		fallback: 'Could not apply high availability'
	});
}

// ------------------------------------------------------------------ drills

export async function loadDrillCatalogue(signal?: AbortSignal): Promise<HaDrillCatalogueView> {
	return call<HaDrillCatalogueView>('/api/v1/ha/drills/catalogue', {
		signal,
		fallback: 'Could not load the drill catalogue'
	});
}

export async function listDrillRuns(signal?: AbortSignal): Promise<HaDrillRunView[]> {
	if (import.meta.env.DEV && fixtureMode()) return (await fixtures()).drillRuns;
	return call<{ runs: HaDrillRunView[] }>('/api/v1/ha/drills/runs?limit=20', {
		signal,
		fallback: 'Could not load drill results'
	}).then((data) => data.runs);
}

export async function runDrill(request: HaDrillRunRequest): Promise<HaDrillRunView> {
	if (import.meta.env.DEV && fixtureMode()) {
		const run = (await fixtures()).drillRuns[0]!;
		return {
			...run,
			id: `hdr_${Date.now()}`,
			scenario: request.scenario,
			resource: { ...run.resource, name: request.resource },
			status: 'running',
			finishedAt: null
		};
	}
	return call<HaDrillRunView>('/api/v1/ha/drills/run', {
		...post(request),
		fallback: 'Could not start the drill'
	});
}

// ------------------------------------------------------------------ regions

export async function loadRegions(signal?: AbortSignal): Promise<RegionsView> {
	if (import.meta.env.DEV && fixtureMode()) return (await fixtures()).regions;
	return call<RegionsView>('/api/v1/ha/regions', {
		signal,
		fallback: 'Could not load regions'
	});
}

// ------------------------------------------------------------------ admin actions

export async function loadCa(signal?: AbortSignal): Promise<CaStatusResponse> {
	if (import.meta.env.DEV && fixtureMode()) return (await fixtures()).caStatus;
	return call<CaStatusResponse>('/api/v1/ha/ca', { signal, fallback: 'Could not load the CA' });
}

export async function rotateCa(): Promise<CaStatusResponse> {
	if (import.meta.env.DEV && fixtureMode())
		throw new HttpError(409, 'Preview only: nothing was rotated.');
	return call<CaStatusResponse>('/api/v1/ha/ca/rotate', {
		method: 'POST',
		fallback: 'Could not rotate the CA'
	});
}

export async function loadMigrationPlan(
	signal?: AbortSignal
): Promise<AttachmentMigrationResponse> {
	if (import.meta.env.DEV && fixtureMode()) return (await fixtures()).migrationPlan;
	return call<AttachmentMigrationResponse>('/api/v1/ha/attachments/migrate', {
		signal,
		fallback: 'Could not load the dry run'
	});
}

/**
 * Move the apps the confirmed dry run listed as `will-move`, and only those: `projects` is the
 * slugs from that plan. Refuses an empty list here; the server refuses one too (422).
 */
export async function applyMigration(projects: readonly string[]): Promise<AttachmentMigrationResponse> {
	if (projects.length === 0) throw new Error('No app to move: run the dry run again.');
	if (import.meta.env.DEV && fixtureMode()) {
		const plan = (await fixtures()).migrationPlan;
		return {
			...plan,
			apply: true,
			projects: plan.projects.map((item) =>
				projects.includes(item.slug) && item.status === 'will-move'
					? { ...item, status: 'moved' as const, reason: 'Moved (preview only).' }
					: item
			)
		};
	}
	return call<AttachmentMigrationResponse>('/api/v1/ha/attachments/migrate', {
		...post({ apply: true, projects: [...projects] }),
		fallback: 'Could not move the apps'
	});
}
