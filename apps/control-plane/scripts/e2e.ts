#!/usr/bin/env bun
/**
 * Control-plane e2e lane (D495): start a throwaway dev server, wait for it, run the REST + agent
 * and MCP OAuth suites against it, then stop it. CI's `e2e` job runs exactly this, so a failure
 * reproduces locally with the same command:
 *
 *   bun run --cwd apps/control-plane test:e2e      (or `bun run test:e2e:control-plane` at the root)
 *
 * The server gets a fresh data directory (deleted afterwards unless YOAL_E2E_KEEP=1) and dev
 * password login. Environment:
 *
 *   YOAL_E2E_PORT      port for the dev server (default 5173; pick another if your own dev server
 *                      or the local edge node already holds 5173)
 *   YOAL_E2E_DATA_DIR  data directory to use instead of a temporary one
 *   YOAL_E2E_KEEP=1    keep the data directory and print where it is
 *   YOAL_E2E_SUITES    comma-separated subset of: rest, mcp-oauth (default both, in that order)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const appDir = resolve(import.meta.dir, '..');
const port = Number(process.env.YOAL_E2E_PORT ?? 5173);
const base = `http://localhost:${port}`;
const ownDataDir = !process.env.YOAL_E2E_DATA_DIR;
const dataDir = process.env.YOAL_E2E_DATA_DIR ?? mkdtempSync(join(tmpdir(), 'yoal-cp-e2e-'));
const SUITES: Record<string, string> = { rest: 'tests/rest.e2e.ts', 'mcp-oauth': 'tests/mcp-oauth.e2e.ts' };
const selected = (process.env.YOAL_E2E_SUITES ?? 'rest,mcp-oauth').split(',').map((name) => name.trim()).filter(Boolean);
for (const name of selected)
	if (!SUITES[name]) {
		console.error(`unknown suite "${name}"; expected one of: ${Object.keys(SUITES).join(', ')}`);
		process.exit(2);
	}

async function answers(): Promise<boolean> {
	try {
		return (await fetch(`${base}/api/setup/status`, { signal: AbortSignal.timeout(2000) })).ok;
	} catch {
		return false;
	}
}

if (await answers()) {
	console.error(`something already answers on ${base}; stop it or set YOAL_E2E_PORT`);
	process.exit(2);
}

console.log(`[e2e] starting the control plane on ${base} (data ${dataDir})`);
const server = Bun.spawn(['bun', 'x', '--bun', 'vite', 'dev', '--port', String(port), '--strictPort'], {
	cwd: appDir,
	env: {
		...process.env,
		YOAL_DEV_PASSWORD_LOGIN: '1',
		YOAL_DATA_DIR: dataDir,
		YOAL_PLATFORM_ORIGIN: base,
		YOAL_CONTENT_DOMAIN: 'localhost',
		BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? 'e2e-secret-0123456789abcdef0123456789',
	},
	stdout: 'inherit',
	stderr: 'inherit',
});

let stopped = false;
async function stop(): Promise<void> {
	if (stopped) return;
	stopped = true;
	server.kill('SIGTERM');
	const exited = await Promise.race([server.exited.then(() => true), Bun.sleep(10_000).then(() => false)]);
	if (!exited) server.kill('SIGKILL');
	if (ownDataDir && process.env.YOAL_E2E_KEEP !== '1') rmSync(dataDir, { recursive: true, force: true });
	else console.log(`[e2e] data directory kept at ${dataDir}`);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
	process.on(signal, () => void stop().then(() => process.exit(130)));

let code = 0;
try {
	let ready = false;
	for (let attempt = 0; attempt < 90 && !ready; attempt++) {
		if (server.exitCode !== null) break;
		ready = await answers();
		if (!ready) await Bun.sleep(1000);
	}
	if (!ready) {
		console.error('[e2e] control plane did not start within 90 s');
		code = 1;
	} else {
		for (const name of selected) {
			console.log(`[e2e] ${name}: bun ${SUITES[name]}`);
			const run = Bun.spawn(['bun', SUITES[name]!], {
				cwd: appDir,
				env: { ...process.env, YOAL_BASE: base },
				stdout: 'inherit',
				stderr: 'inherit',
			});
			const exit = await run.exited;
			if (exit !== 0) {
				console.error(`[e2e] ${name} failed (exit ${exit})`);
				code = exit;
				break;
			}
		}
	}
} finally {
	await stop();
}
process.exit(code);
