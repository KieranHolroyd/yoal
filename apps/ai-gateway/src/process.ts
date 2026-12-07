import { readFileSync, statSync, unlinkSync } from 'node:fs';
import { AI_GATEWAY_SOCKET_PATH, aiGatewayDesiredSchema, type AiGatewayDesired } from '@yoal/contracts';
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

function loadState(statePath: string): { state: AiGatewayDesired; mtimeMs: number } | null {
	try {
		const st = statSync(statePath);
		const raw = JSON.parse(readFileSync(statePath, 'utf8'));
		const parsed = aiGatewayDesiredSchema.safeParse(raw);
		if (!parsed.success) return null;
		return { state: parsed.data, mtimeMs: st.mtimeMs };
	} catch {
		return null;
	}
}

export async function runAiGatewayProcess(options: AiGatewayProcessOptions = {}): Promise<void> {
	const statePath = process.env.YOAL_AI_GATEWAY_STATE ?? '/run/yoal/ai-gateway-state.json';
	const socketPath = process.env.YOAL_AI_GATEWAY_SOCKET ?? AI_GATEWAY_SOCKET_PATH;
	const listenPort = process.env.YOAL_AI_GATEWAY_PORT ? Number(process.env.YOAL_AI_GATEWAY_PORT) : null;
	const nodeToken = options.nodeToken ?? process.env.YOAL_NODE_TOKEN;

	const initial = loadState(statePath);
	let lastMtime = initial?.mtimeMs ?? 0;
	const app = new AiGatewayApp(initial?.state ?? emptyState, { nodeToken, ...(options.fetchFn ? { fetchFn: options.fetchFn } : {}) });

	const reload = () => {
		try {
			const st = statSync(statePath);
			if (st.mtimeMs === lastMtime) return;
			const loaded = loadState(statePath);
			if (loaded) {
				lastMtime = loaded.mtimeMs;
				app.reload(loaded.state);
			}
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
	const usageTimer = setInterval(() => {
		app.flushUsage().catch((err) => {
			console.error('[ai-gateway] usage flush failed:', err instanceof Error ? err.message : err);
		});
	}, 10_000);

	let server: ReturnType<typeof Bun.serve>;
	if (listenPort) {
		server = Bun.serve({
			hostname: '127.0.0.1',
			port: listenPort,
			idleTimeout: 255,
			fetch: (req) => app.handle(req),
		});
		console.log(`[ai-gateway] listening on http://127.0.0.1:${server.port}`);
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
		console.log(`[ai-gateway] listening on unix://${socketPath}`);
	}

	const shutdown = async () => {
		clearInterval(reloadTimer);
		clearInterval(usageTimer);
		await app.flushUsage().catch(() => {});
		server.stop(true);
		process.exit(0);
	};

	signals.on('SIGINT', () => void shutdown());
	signals.on('SIGTERM', () => void shutdown());
}

if (import.meta.main) await runAiGatewayProcess();
