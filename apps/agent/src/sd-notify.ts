/**
 * Lightweight systemd `sd_notify` + `WatchdogSec=` helper (docs/HA-PLANES.md H30).
 *
 * Uses `/usr/bin/systemd-notify` when `NOTIFY_SOCKET` is set by systemd (`Type=notify`), and is a
 * clean no-op in dev, containers or tests where `NOTIFY_SOCKET` is absent. Never throws.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const NOTIFY_BIN = '/usr/bin/systemd-notify';

function send(args: string[]): void {
	if (!process.env.NOTIFY_SOCKET || !existsSync(NOTIFY_BIN)) return;
	try {
		const child = spawn(NOTIFY_BIN, args, { stdio: 'ignore', env: process.env });
		child.on('error', () => undefined);
	} catch {
		// Best-effort notification; never crash the daemon.
	}
}

export function notifyReady(status?: string): void {
	send(status ? ['--ready', `--status=${status}`] : ['--ready']);
}

export function notifyStopping(): void {
	send(['STOPPING=1']);
}

export interface WatchdogHandle {
	enabled: boolean;
	stop(): void;
}

/**
 * Start a periodic `WATCHDOG=1` heartbeat at half of `WATCHDOG_USEC` (default 10 s when
 * `NOTIFY_SOCKET` is set). Returns a handle that clears the timer on shutdown.
 */
export function startWatchdog(): WatchdogHandle {
	if (!process.env.NOTIFY_SOCKET || !existsSync(NOTIFY_BIN)) {
		return { enabled: false, stop: () => undefined };
	}
	const usec = Number(process.env.WATCHDOG_USEC ?? '0');
	const intervalMs =
		Number.isFinite(usec) && usec >= 2_000_000
			? Math.max(2_000, Math.min(15_000, Math.floor(usec / 2_000)))
			: 10_000;
	const timer = setInterval(() => {
		send(['WATCHDOG=1']);
	}, intervalMs);
	timer.unref();
	return {
		enabled: true,
		stop: () => clearInterval(timer),
	};
}
