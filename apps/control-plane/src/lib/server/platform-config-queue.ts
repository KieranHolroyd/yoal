import type { Principal } from '@yoal/contracts';
import { core } from './core.js';
import {
	OWNER_ONLY_MESSAGE,
	configAvailability,
	configInFlight,
	saveConfigLocally,
	submitConfigRequest
} from './platform-config.js';

/**
 * Queueing a platform settings change for the root helper (docs/OPS.md §4.3), shared by the
 * dashboard's settings actions (`queueConfig` in settings/_platform.server.ts, which turns a refusal
 * into a form failure) and the REST routes that make the same change (`POST /api/v1/ha/apply-flags`,
 * D301). One gate, one audit record, whichever surface asked.
 */

/**
 * Email, backups, alerts and similar install-wide settings need a platform administrator who also
 * owns the current org. The platform decision comes from the caller's bindings (IAM.md I24);
 * D129's session-only condition still refuses API keys and MCP tokens.
 */
export function canConfigure(principal: Principal | undefined): principal is Principal {
	return (
		principal !== undefined &&
		core.ctx.platformIam.canAdminister(principal) &&
		principal.permissions.has('iam:manage-owners')
	);
}

export type PlatformConfigBody = Parameters<typeof submitConfigRequest>[1];

export type QueueOutcome =
	| { ok: true; success: string; requestId?: string; local?: true }
	| { ok: false; status: number; message: string };

/** Gate, then queue a request for the root helper and audit it (keys only, never values). */
export function queuePlatformConfig(
	principal: Principal | undefined,
	body: PlatformConfigBody,
	success: string
): QueueOutcome {
	if (!canConfigure(principal)) return { ok: false, status: 403, message: OWNER_ONLY_MESSAGE };
	const availability = configAvailability();
	if (availability === 'local' && body.action === 'telemetry')
		return {
			ok: false,
			status: 409,
			message: body.enabled
				? 'On a dev server, run `bun run dev:clickhouse --background`, then restart the dev server.'
				: 'On a dev server, run `bun run dev:clickhouse --stop` (and --reset to delete its data).'
		};
	if (
		availability === 'local' &&
		(body.action === 'telemetry-memory' || body.action === 'telemetry-restart')
	)
		return {
			ok: false,
			status: 409,
			message:
				body.action === 'telemetry-memory'
					? `On a dev server, run \`bun run dev:clickhouse --stop\`, then \`bun run dev:clickhouse --background --memory ${body.memoryMb ?? 768}\`.`
					: 'On a dev server, run `bun run dev:clickhouse --stop`, then `bun run dev:clickhouse --background`.'
		};
	if (availability === 'local' && body.action === 'object-store')
		return {
			ok: false,
			status: 409,
			message:
				'A dev server takes its object store from YOAL_OBJECT_STORE and its keys in the shell environment. Change them there and restart it.'
		};
	if (availability === 'local' && body.action === 'domains')
		return {
			ok: false,
			status: 409,
			message:
				'A dev server takes its domains from YOAL_PLATFORM_ORIGIN and YOAL_CONTENT_DOMAIN. Change them there and restart it.'
		};
	if (availability === 'local') {
		// Dev server: no root helper; save to .data/platform-settings.json (see local-settings.ts).
		try {
			const changed = saveConfigLocally(principal, body);
			core.ctx.audit.record({
				principal,
				action: 'platform.config',
				resource: 'platform',
				args: { local: true, changed },
				result: 'ok'
			});
			return {
				ok: true,
				local: true,
				success: changed.length
					? 'Saved to .data/platform-settings.json. Restart the dev server to use the new settings.'
					: 'Nothing changed; the settings already match.'
			};
		} catch (cause) {
			return { ok: false, status: 400, message: (cause as Error).message };
		}
	}
	if (availability === 'unmanaged')
		return {
			ok: false,
			status: 409,
			message:
				'This control plane is not an installed release, so its settings come from the shell environment. Edit them there.'
		};
	if (availability === 'not-enabled')
		return {
			ok: false,
			status: 409,
			message:
				'Dashboard settings are not enabled on this host yet. Run `sudo yoal-update-self check` on the server once.'
		};
	if (configInFlight())
		return {
			ok: false,
			status: 409,
			message: 'Another settings change is still being applied. Try again in a moment.'
		};

	const args =
		body.action === 'configure'
			? { section: body.section, set: Object.keys(body.set), unset: body.unset }
			: body.action === 'backups'
				? { enabled: body.enabled }
				: body.action === 'telemetry'
					? { enabled: body.enabled, purgeData: body.purgeData }
					: body.action === 'telemetry-memory'
						? { memoryMb: body.memoryMb }
						: body.action === 'domains'
							? {
									platformHost: body.platformHost,
									contentDomain: body.contentDomain,
									tls: body.tls,
									// Never the token itself.
									cloudflareToken: body.cloudflareToken ? 'replaced' : 'kept'
								}
							: body.action === 'object-store'
								? {
										kind: body.kind,
										copy: body.copy,
										// Key names only, never values.
										keys: Object.keys(body.set),
										gcsCredentials: body.gcsCredentials ? 'replaced' : 'kept'
									}
								: {};
	const action =
		body.action === 'configure'
			? 'platform.config'
			: body.action === 'backups'
				? 'platform.backups'
				: body.action === 'telemetry'
					? 'platform.telemetry'
					: body.action === 'telemetry-memory'
						? 'platform.telemetryMemory'
						: body.action === 'telemetry-restart'
							? 'platform.telemetryRestart'
							: body.action === 'domains'
								? 'platform.domains'
								: body.action === 'object-store'
									? 'platform.objectStore'
									: body.action === 'push-keys'
										? 'platform.pushKeys'
										: 'platform.restoreDrill';
	try {
		const requestId = submitConfigRequest(principal, body);
		core.ctx.audit.record({
			principal,
			action,
			resource: 'platform',
			args: { ...args, requestId },
			result: 'ok'
		});
		return { ok: true, success, requestId };
	} catch (cause) {
		const message = (cause as Error).message;
		core.ctx.audit.record({
			principal,
			action,
			resource: 'platform',
			args,
			result: 'error',
			error: message
		});
		return { ok: false, status: 400, message: `Could not queue the change: ${message}` };
	}
}
