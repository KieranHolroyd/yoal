/**
 * The in-process inbox bus (docs/NOTIFICATIONS.md §6). Every activity write, notification and
 * receipt change is published here with a monotonic sequence number; the SSE endpoint subscribes
 * once per open dashboard tab and renders each event for its own principal.
 *
 * One control plane serves writes (standbys are read-only), so an in-process bus reaches every
 * open stream. A stream that reconnects resyncs from a fresh snapshot, so nothing depends on the
 * bus holding history.
 */

export type InboxBusEvent =
	| {
			kind: 'activity';
			activityId: string;
			orgId: string | null;
			visibility: string;
			actorId: string | null;
	  }
	| {
			kind: 'notification';
			notificationId: string;
			audienceType: string;
			audienceId: string | null;
	  }
	| { kind: 'receipts'; userId: string; ids: string[] | 'all'; state: 'read' | 'unread' | 'archived' | 'unarchived' | 'snoozed' }
	/** Standing conditions may have changed; `orgId` null means any org. */
	| { kind: 'notices'; orgId: string | null };

export type InboxBusMessage = InboxBusEvent & { seq: number };

type Listener = (event: InboxBusMessage) => void;

export class InboxBus {
	#seq = 0;
	readonly #listeners = new Set<Listener>();

	get cursor(): number {
		return this.#seq;
	}

	publish(event: InboxBusEvent): void {
		const message = { ...event, seq: ++this.#seq } as InboxBusMessage;
		for (const listener of this.#listeners) {
			try {
				listener(message);
			} catch (error) {
				console.error('[inbox] listener failed:', error);
			}
		}
	}

	subscribe(listener: Listener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	get listenerCount(): number {
		return this.#listeners.size;
	}
}
