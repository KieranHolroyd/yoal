import type { PlacementRefusal } from './placement.ts';

/** One refused placement, as the Capacity page lists it (D473). */
export interface PlacementRefusalRecord {
	at: number;
	/** What was being placed: an app, a Kubernetes cluster, a database… */
	kind: string;
	name: string;
	orgId: string | null;
	memoryMb: number | null;
	message: string;
	/** Per node, when the placer judged nodes one by one. */
	rejections: PlacementRefusal[];
}

/**
 * The last few placement refusals this control plane answered, newest first. Kept in memory only:
 * it is a recent-history aid for the Capacity page, not a ledger, and it starts empty after a
 * restart or on a standby (D473).
 */
export class PlacementRefusalLog {
	private readonly rows: PlacementRefusalRecord[] = [];

	constructor(private readonly limit = 50) {}

	record(row: Omit<PlacementRefusalRecord, 'rejections'> & { rejections?: PlacementRefusal[] }): void {
		this.rows.unshift({ ...row, rejections: (row.rejections ?? []).slice(0, 32) });
		if (this.rows.length > this.limit) this.rows.length = this.limit;
	}

	recent(limit = 20): PlacementRefusalRecord[] {
		return this.rows.slice(0, limit).map((row) => ({ ...row, rejections: [...row.rejections] }));
	}
}
