const ONCE = { once: true } as const;

export type SleepFn = (ms: number, signal: AbortSignal) => Promise<void>;

/**
 * Sleep for `ms`, resolving early if `signal` aborts. Never rejects and reuses a shared listener
 * options object to minimise per-tick allocations across idle agent loops.
 */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
	if (signal.aborted || ms <= 0) return Promise.resolve();
	return new Promise<void>((resolve) => {
		const finish = (): void => {
			clearTimeout(timer);
			signal.removeEventListener('abort', finish);
			resolve();
		};
		const timer = setTimeout(finish, ms);
		signal.addEventListener('abort', finish, ONCE);
	});
}

/**
 * Reusable single-waiter wakeup latch.
 *
 * Parked idle loops wait on `wait(signal)` with zero timers and no per-sleep `AbortController` /
 * `AbortSignal.any` allocation. A `notify()` that lands before `wait()` sets `pending = true` so
 * the next wait returns immediately and signals are never lost.
 */
export class WakeLatch {
	private pending = false;
	private resolveWaiter: (() => void) | null = null;

	/** Wake a parked waiter, or remember the signal for the next `wait()` / `waitFor()`. */
	notify(): void {
		if (this.resolveWaiter) {
			const resolve = this.resolveWaiter;
			this.resolveWaiter = null;
			resolve();
			return;
		}
		this.pending = true;
	}

	/** Drop any unconsumed pending notification (used before entering a cooldown wait). */
	clear(): void {
		this.pending = false;
	}

	/** Wait until `notify()` is called or `signal` aborts. */
	wait(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.resolve();
		if (this.pending) {
			this.pending = false;
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			const finish = (): void => {
				if (this.resolveWaiter === finish) this.resolveWaiter = null;
				signal.removeEventListener('abort', finish);
				resolve();
			};
			this.resolveWaiter = finish;
			signal.addEventListener('abort', finish, ONCE);
		});
	}

	/**
	 * Wait up to `ms`, returning early if `notify()` is called or `signal` aborts.
	 * Pass `sleepFn` in tests to drive the timer without real waits.
	 */
	waitFor(ms: number, signal: AbortSignal, sleepFn?: SleepFn): Promise<void> {
		if (signal.aborted || ms <= 0) return Promise.resolve();
		if (this.pending) {
			this.pending = false;
			return Promise.resolve();
		}
		if (sleepFn) {
			const controller = new AbortController();
			const onOuterAbort = (): void => controller.abort();
			signal.addEventListener('abort', onOuterAbort, ONCE);
			const wake = (): void => {
				if (this.resolveWaiter === wake) this.resolveWaiter = null;
				controller.abort();
			};
			this.resolveWaiter = wake;
			return sleepFn(ms, controller.signal).finally(() => {
				if (this.resolveWaiter === wake) this.resolveWaiter = null;
				signal.removeEventListener('abort', onOuterAbort);
			});
		}
		return new Promise<void>((resolve) => {
			const finish = (): void => {
				clearTimeout(timer);
				if (this.resolveWaiter === finish) this.resolveWaiter = null;
				signal.removeEventListener('abort', finish);
				resolve();
			};
			this.resolveWaiter = finish;
			const timer = setTimeout(finish, ms);
			signal.addEventListener('abort', finish, ONCE);
		});
	}
}
