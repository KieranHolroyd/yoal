const ONCE = { once: true } as const;

/**
 * In-process multi-waiter wakeup hub for control-plane long-poll handlers (docs/IDLE-COST.md H5).
 *
 * Replaces `while (!ready) await Bun.sleep(250)` loops that woke the event loop and queried SQLite
 * ~20 times/sec while idle. Waiters park with one timer and zero DB queries until `notify()`,
 * `timeoutMs` or `signal` abort, and always detach their listeners on exit.
 */
export class SignalWaiter {
	private readonly waiters = new Set<() => void>();

	/** Number of currently parked waiters (diagnostics and tests). */
	get size(): number {
		return this.waiters.size;
	}

	/** Wake every parked waiter immediately. */
	notify(): void {
		if (this.waiters.size === 0) return;
		const snapshot = [...this.waiters];
		this.waiters.clear();
		for (const wake of snapshot) wake();
	}

	/**
	 * Wait up to `timeoutMs` for `notify()`. Resolves `true` if woken by `notify()`, `false` on
	 * timeout or abort.
	 */
	wait(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
		if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let done = false;
			const finish = (notified: boolean): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				this.waiters.delete(onNotify);
				signal?.removeEventListener('abort', onAbort);
				resolve(notified);
			};
			const onNotify = (): void => finish(true);
			const onAbort = (): void => finish(false);
			this.waiters.add(onNotify);
			const timer = setTimeout(() => finish(false), timeoutMs);
			timer.unref?.();
			signal?.addEventListener('abort', onAbort, ONCE);
		});
	}
}

/**
 * Per-key multi-waiter hub (e.g. keyed by `nodeId` for task and job long-polls). Empty buckets are
 * removed automatically so disconnected nodes leave no state behind.
 */
export class KeyedSignalWaiter {
	private readonly byKey = new Map<string, Set<() => void>>();

	/** Number of parked waiters for `key` (or across all keys when omitted). */
	size(key?: string): number {
		if (key !== undefined) return this.byKey.get(key)?.size ?? 0;
		let total = 0;
		for (const set of this.byKey.values()) total += set.size;
		return total;
	}

	notify(key: string): void {
		const set = this.byKey.get(key);
		if (!set || set.size === 0) return;
		this.byKey.delete(key);
		for (const wake of set) wake();
	}

	notifyAll(): void {
		if (this.byKey.size === 0) return;
		const all = [...this.byKey.values()];
		this.byKey.clear();
		for (const set of all) for (const wake of set) wake();
	}

	wait(key: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
		if (timeoutMs <= 0 || signal?.aborted) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let done = false;
			let bucket = this.byKey.get(key);
			if (!bucket) {
				bucket = new Set();
				this.byKey.set(key, bucket);
			}
			const finish = (notified: boolean): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				const current = this.byKey.get(key);
				if (current) {
					current.delete(onNotify);
					if (current.size === 0) this.byKey.delete(key);
				}
				signal?.removeEventListener('abort', onAbort);
				resolve(notified);
			};
			const onNotify = (): void => finish(true);
			const onAbort = (): void => finish(false);
			bucket.add(onNotify);
			const timer = setTimeout(() => finish(false), timeoutMs);
			timer.unref?.();
			signal?.addEventListener('abort', onAbort, ONCE);
		});
	}
}
