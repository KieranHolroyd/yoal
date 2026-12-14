/**
 * Reading the platform database's Litestream replica for Platform → Platform backups.
 *
 * A host replicates with one of two lineages (scripts/release/litestream-lineage.ts): the 0.3
 * binary with `/etc/yoal/litestream.yml`, or the release's own 0.5 binary with
 * `/etc/yoal/litestream-v5.yml`. Which one is live is decided by the installed unit's `ExecStart`,
 * never by which files exist: after an upgrade both configs stay on disk, and the 0.3 replica
 * stops moving. Asking the wrong one is slow as well as wrong: `litestream generations` (0.3)
 * walks every WAL segment in the bucket and took over two minutes on prod, while the 0.5 reads
 * below take well under a second.
 */

export interface LitestreamCommand {
	bin: string;
	config: string;
	lineage: '0.3' | '0.5';
}

export interface Replication {
	ok: boolean;
	/** Newest replicated position (end of the latest generation, or the newest LTX file). */
	latestAt: string | null;
	/** 0 when the replica holds the local database's latest transaction. */
	lagSeconds: number | null;
	generations: number;
	error?: string;
}

const BUNDLED_SUFFIX = '/litestream/litestream';

/** The lineage a binary and config belong to: the bundled binary or a `-v5` config is 0.5. */
export function litestreamLineage(bin: string, config: string): '0.3' | '0.5' {
	return bin.endsWith(BUNDLED_SUFFIX) || /-v5\.ya?ml$/.test(config) ? '0.5' : '0.3';
}

/**
 * The binary and config from a `yoal-litestream.service` body, as `restore.sh` and the drill read
 * them. Null when the unit has no `replicate` ExecStart with a `-config`.
 */
export function parseLitestreamUnit(body: string): { bin: string; config: string } | null {
	const exec = /^ExecStart=(.*)$/m.exec(body)?.[1]?.trim();
	if (!exec) return null;
	const bin = exec.split(/\s+/)[0]!.replace(/^[-@+!:]+/, '');
	const config = /(?:^|\s)-config\s+(\S+)/.exec(exec)?.[1];
	return bin && config ? { bin, config } : null;
}

const NOT_LISTED = 'Litestream could not list the replica in R2.';

/** `litestream generations` (0.3): the newest generation's end. */
export function replicationFrom03(stdout: string, now: number): Replication {
	let latest = 0;
	let generations = 0;
	for (const line of stdout.trim().split('\n').slice(1)) {
		const columns = line.trim().split(/\s+/);
		const end = Date.parse(columns.at(-1) ?? '');
		if (!Number.isFinite(end)) continue;
		generations++;
		latest = Math.max(latest, end);
	}
	return latest
		? {
				ok: true,
				latestAt: new Date(latest).toISOString(),
				lagSeconds: Math.max(0, Math.round((now - latest) / 1000)),
				generations
			}
		: noBackups();
}

interface LtxFile {
	max_txid?: unknown;
	timestamp?: unknown;
}

function parseJsonArray(text: string | null): unknown[] | null {
	if (text === null) return null;
	try {
		const parsed = JSON.parse(text) as unknown;
		return Array.isArray(parsed) ? parsed : null;
	} catch {
		return null;
	}
}

/** A 16-hex-digit Litestream txid, or null. */
function txid(value: unknown): bigint | null {
	return typeof value === 'string' && /^[0-9a-f]{1,16}$/i.test(value) ? BigInt(`0x${value}`) : null;
}

/**
 * Litestream 0.5: `ltx -json` (the replica's LTX files at one level) and `status -json` (the local
 * database's transaction). The replica is current when its newest file reaches the local txid, so
 * an idle database is not reported as lagging; otherwise the lag is the newest file's age.
 * `ltx` null means the listing failed; `status` null means the local position is unknown.
 */
export function replicationFrom05(input: {
	ltx: string | null;
	status: string | null;
	databasePath: string;
	now: number;
}): Replication {
	const files = parseJsonArray(input.ltx);
	if (!files)
		return { ok: false, latestAt: null, lagSeconds: null, generations: 0, error: NOT_LISTED };
	let latest = 0;
	let replicaTxid: bigint | null = null;
	for (const file of files as LtxFile[]) {
		const at = typeof file?.timestamp === 'string' ? Date.parse(file.timestamp) : NaN;
		if (Number.isFinite(at)) latest = Math.max(latest, at);
		const id = txid(file?.max_txid);
		if (id !== null && (replicaTxid === null || id > replicaTxid)) replicaTxid = id;
	}
	if (!latest) return noBackups();
	const statuses = parseJsonArray(input.status) as Array<{
		database?: unknown;
		local_txid?: unknown;
	}> | null;
	const local = statuses?.find((entry) => entry?.database === input.databasePath) ?? statuses?.[0];
	const localTxid = txid(local?.local_txid);
	const caughtUp = localTxid !== null && replicaTxid !== null && replicaTxid >= localTxid;
	return {
		ok: true,
		latestAt: new Date(latest).toISOString(),
		lagSeconds: caughtUp ? 0 : Math.max(0, Math.round((input.now - latest) / 1000)),
		generations: 1
	};
}

function noBackups(): Replication {
	return {
		ok: false,
		latestAt: null,
		lagSeconds: null,
		generations: 0,
		error: 'No backups in R2 yet.'
	};
}

export { NOT_LISTED as LITESTREAM_NOT_LISTED };
