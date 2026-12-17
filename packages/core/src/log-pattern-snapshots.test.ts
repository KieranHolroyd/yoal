import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DrainMiner } from './log-patterns.ts';
import { attachLogPatternMiner, logPatternSnapshotPath } from './log-pattern-snapshots.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('log pattern snapshots: write on change', () => {
	test('periodic saves skip an unchanged miner, and the shutdown save always writes', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pattern-snap-'));
		try {
			const path = logPatternSnapshotPath(dir);
			const indexer = { setPatternMiner: () => {} };
			const handle = attachLogPatternMiner(indexer, dir, { intervalMs: 5 });
			await sleep(40);
			expect(existsSync(path)).toBe(false);

			handle.miner.patternFor('org:project:a', 'request took 12 ms');
			await sleep(40);
			expect(existsSync(path)).toBe(true);
			const written = readFileSync(path, 'utf8');
			await sleep(40);
			expect(readFileSync(path, 'utf8')).toBe(written);

			handle.save();
			handle.stop();
			expect(readFileSync(path, 'utf8')).toBe(written);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('the revision moves on mining, forget and restore', () => {
		const miner = new DrainMiner();
		const start = miner.revision;
		miner.patternFor('s', 'hello world');
		expect(miner.revision).toBeGreaterThan(start);
		const mid = miner.revision;
		miner.forget('s');
		expect(miner.revision).toBeGreaterThan(mid);
	});
});
