import { readFileSync, statSync, unlinkSync } from 'node:fs';
import { AI_GATEWAY_SOCKET_PATH, aiGatewayDesiredSchema, type AiGatewayDesired } from '@yoal/contracts';
import { GatewayResponseCache, SqliteResponseCacheStore } from './cache.ts';
import { DEFAULT_LIMIT_SYNC_INTERVAL_MS } from './limit-sync.ts';
import { AiGatewayApp } from './server.ts';

/**
 * Standalone `yoal-ai-gateway` ingress process (docs/AI.md §7.1, AI11).
 *
 * Reads the desired-state snapshot written by `yoal-agent` at `YOAL_AI_GATEWAY_STATE`,
 * reloads on SIGHUP or mtime change, serves `YOAL_AI_GATEWAY_SOCKET` (Unix socket routed by Caddy),
 * and flushes hourly usage batches every 10 s. Production runs it as `yoal-agent ai-gateway`
 * (yoal-ai-gateway.service); `bun src/process.ts` runs it directly for development.
 */

export interface AiGatewayProcessOptions {
	/** Bearer token for `/api/agent/ai/{wake,usage}`; defaults to `YOAL_NODE_TOKEN`. */
	nodeToken?: string;
	/** Outbound fetch (the agent passes one that reaches the control plane over its unix socket). */
	fetchFn?: typeof fetch;
}

const emptyState: AiGatewayDesired = {
	host: 'ai.localhost',
	gatewayCount: 1,
	jwks: [],
	routes: [],
	directRoutes: [],
	providers: [],
	aliases: [],
	keys: [],
	digest: '0'.repeat(64),
};

type LoadedState =
	| { ok: true; state: AiGatewayDesired; mtimeMs: number }
	| { ok: false; mtimeMs: number | null; reason: string };

function loadState(statePath: string): LoadedState {
	let mtimeMs: number | null = null;
	try {
		mtimeMs = statSync(statePath).mtimeMs;
		const raw = JSON.parse(readFileSync(statePath, 'utf8'));
		const parsed = aiGatewayDesiredSchema.safeParse(raw);
		if (!parsed.success)
			return {
				ok: false,
				mtimeMs,
				reason: parsed.error.issues
					.slice(0, 5)
					.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
					.join('; '),
			};
		return { ok: true, state: parsed.data, mtimeMs };
	} catch (error) {
		return { ok: false, mtimeMs, reason: error instanceof Error ? error.message : String(error) };
	}
}

export async function runAiGatewayProcess(options: AiGatewayProcessOptions = {}): Promise<void> {
	const statePath = process.env.YOAL_AI_GATEWAY_STATE ?? '/run/yoal/ai-gateway-state.json';
	const socketPath = process.env.YOAL_AI_GATEWAY_SOCKET ?? AI_GATEWAY_SOCKET_PATH;
	const listenPort = process.env.YOAL_AI_GATEWAY_PORT ? Number(process.env.YOAL_AI_GATEWAY_PORT) : null;
	const nodeToken = options.nodeToken ?? process.env.YOAL_NODE_TOKEN;

	const initial = loadState(statePath);
	let lastMtime = initial.ok ? initial.mtimeMs : 0;
	const cacheMaxBytesRaw = process.env.YOAL_AI_GATEWAY_CACHE_MAX_BYTES
		? Number(process.env.YOAL_AI_GATEWAY_CACHE_MAX_BYTES)
		: undefined;
	const cacheMaxBytes =
		cacheMaxBytesRaw !== undefined && Number.isFinite(cacheMaxBytesRaw) && cacheMaxBytesRaw > 0
			? Math.floor(cacheMaxBytesRaw)
			: undefined;
	const cachePath = process.env.YOAL_AI_GATEWAY_CACHE_PATH?.trim() || null;
	let cacheBackingStore: SqliteResponseCacheStore | undefined;
	if (cachePath) {
		cacheBackingStore = new SqliteResponseCacheStore(cachePath, {
			...(cacheMaxBytes ? { maxBytes: cacheMaxBytes * 4 } : {}),
		});
	}
	const cache = new GatewayResponseCache({
		...(cacheMaxBytes ? { maxBytes: cacheMaxBytes } : {}),
		...(cacheBackingStore ? { backingStore: cacheBackingStore } : {}),
	});
	const app = new AiGatewayApp(initial.ok ? initial.state : emptyState, {
		nodeToken,
		cache,
		...(options.fetchFn ? { fetchFn: options.fetchFn } : {}),
	});
	// Each broken state file is reported once, not every 2 s poll.
	let reportedBadMtime: number | null = null;
	const reportBadState = (loaded: Extract<LoadedState, { ok: false }>, serving: string) => {
		if (loaded.mtimeMs !== null && loaded.mtimeMs === reportedBadMtime) return;
		reportedBadMtime = loaded.mtimeMs;
		app.logs.journal('error', 'state_invalid', { path: statePath, reason: loaded.reason, serving });
	};
	if (!initial.ok) reportBadState(initial, 'an empty state until the agent writes a valid one');

	const reload = () => {
		try {
			const st = statSync(statePath);
			if (st.mtimeMs === lastMtime) return;
			const loaded = loadState(statePath);
			if (loaded.ok) {
				lastMtime = loaded.mtimeMs;
				reportedBadMtime = null;
				const before = app.digest;
				app.reload(loaded.state);
				if (app.digest !== before)
					app.logs.journal('info', 'state_loaded', {
						digest: loaded.state.digest.slice(0, 12),
						routes: loaded.state.routes.length,
						keys: loaded.state.keys.length,
					});
			} else reportBadState(loaded, 'the last good state');
		} catch {}
	};

	const signals = process as unknown as {
		on(event: 'SIGHUP' | 'SIGINT' | 'SIGTERM', listener: () => void): void;
	};

	signals.on('SIGHUP', () => {
		lastMtime = 0;
		reload();
	});

	const reloadTimer = setInterval(reload, 2_000);
	let usageFailing = false;
	const usageTimer = setInterval(() => {
		app
			.flushUsage()
			.then(() => {
				if (usageFailing) app.logs.journal('info', 'usage_flush_recovered');
				usageFailing = false;
			})
			.catch((err) => {
				// Usage for the failed batch is lost; say so once per outage, not every 10 s.
				if (!usageFailing)
					app.logs.journal('error', 'usage_flush_failed', { error: err instanceof Error ? err.message : String(err) });
				usageFailing = true;
			});
	}, 10_000);
	// Request lines for orgs (docs/AI.md §7.8), every 2 s like the agent's record batcher.
	const logTimer = setInterval(() => {
		app.flushLogs().catch(() => undefined);
	}, 2_000);
	// Shared RPM/TPM windows across gateways (docs/AI.md §7.5, D460); a no-op with one gateway.
	const limitSyncMs = Number(process.env.YOAL_AI_GATEWAY_LIMIT_SYNC_MS) || DEFAULT_LIMIT_SYNC_INTERVAL_MS;
	let limitSyncFailing = false;
	let limitSyncBusy = false;
	const limitSyncTimer = setInterval(() => {
		if (limitSyncBusy) return;
		limitSyncBusy = true;
		app
			.syncLimitWindows()
			.then((synced) => {
				if (synced && limitSyncFailing) app.logs.journal('info', 'limit_sync_recovered');
				if (synced) limitSyncFailing = false;
			})
			.catch((err) => {
				// Limits fall back to limit / gatewayCount per gateway; say so once per outage.
				if (!limitSyncFailing)
					app.logs.journal('warn', 'limit_sync_failed', { error: err instanceof Error ? err.message : String(err) });
				limitSyncFailing = true;
			})
			.finally(() => {
				limitSyncBusy = false;
			});
	}, limitSyncMs);

	let server: ReturnType<typeof Bun.serve>;
	if (listenPort) {
		server = Bun.serve({
			hostname: '127.0.0.1',
			port: listenPort,
			idleTimeout: 255,
			fetch: (req) => app.handle(req),
		});
		app.logs.journal('info', 'listening', { address: `http://127.0.0.1:${server.port}`, routes: app.routeCount });
	} else {
		try {
			unlinkSync(socketPath);
		} catch {}
		server = Bun.serve({
			unix: socketPath,
			// Bun's 10 s default would cut off slow CPU inference before its first byte. Its types
			// omit `idleTimeout` for unix listeners, but it applies (as in the studio process).
			...({ idleTimeout: 255 } as object),
			fetch: (req) => app.handle(req),
		});
		app.logs.journal('info', 'listening', { address: `unix://${socketPath}`, routes: app.routeCount });
	}

	const shutdown = async () => {
		clearInterval(reloadTimer);
		clearInterval(usageTimer);
		clearInterval(logTimer);
		clearInterval(limitSyncTimer);
		await app.flushUsage().catch(() => {});
		await app.flushLogs().catch(() => {});
		cacheBackingStore?.close();
		server.stop(true);
		process.exit(0);
	};

	signals.on('SIGINT', () => void shutdown());
	signals.on('SIGTERM', () => void shutdown());
}

if (import.meta.main) await runAiGatewayProcess();
