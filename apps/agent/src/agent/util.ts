/** Small helpers shared by the agent modules: logging, error text, sleeps and backoff. */

import { readFileSync } from 'node:fs';
import { abortableSleep } from '../wake-latch.ts';

export class Backoff {
	private readonly initialMs: number;
	private readonly maxMs: number;
	private currentMs: number;

	constructor(initialMs: number, maxMs: number) {
		this.initialMs = initialMs;
		this.maxMs = maxMs;
		this.currentMs = initialMs;
	}

	next(): number {
		const value = this.currentMs;
		this.currentMs = Math.min(this.maxMs, this.currentMs * 2);
		return value;
	}

	reset(): void {
		this.currentMs = this.initialMs;
	}
}

export function requestPath(url: string): string {
	try {
		return new URL(url).pathname;
	} catch {
		return '/';
	}
}

export function errorText(error: unknown): string {
	if (error instanceof Error) return error.name === 'AbortError' ? 'aborted' : error.message;
	return String(error);
}

export function sleep(ms: number, signal: AbortSignal): Promise<void> {
	return abortableSleep(ms, signal);
}

export function log(level: 'info' | 'warn' | 'error', message: string): void {
	const line = `[yoal-agent ${new Date().toISOString()}] ${level.toUpperCase()} ${message}`;
	if (level === 'error') console.error(line);
	else if (level === 'warn') console.warn(line);
	else console.log(line);
}

/** The kernel's id for this boot, or null off Linux (the workload diff cache then never expires). */
export function readBootId(): string | null {
	try {
		const id = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
		return /^[0-9a-f-]{36}$/.test(id) ? id : null;
	} catch {
		return null;
	}
}
