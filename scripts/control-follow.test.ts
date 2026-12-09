import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlFollowController, parseTxidHex, type ReplicaStatusFile } from './control-follow.ts';
import { CONTROL_FOLLOW_UNIT, controlFollowUnit } from './systemd/control-follow.ts';

describe('yoal-control-follow watchdog & status writer (CONTROL-STANDBY-BUILD P2)', () => {
	const dirs: string[] = [];

	afterEach(() => {
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});

	test('parseTxidHex parses Litestream 0.5 hex TXIDs', () => {
		expect(parseTxidHex('000000000000001a')).toBe(26n);
		expect(parseTxidHex('  0000000000000100\n')).toBe(256n);
		expect(parseTxidHex(null)).toBeNull();
	});

	test('writes ha-control-replica.json atomically and restarts child after 10s stall', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'yoal-follow-'));
		dirs.push(dir);
		const dbPath = join(dir, 'yoal.db');
		const statusPath = join(dir, 'ha-control-replica.json');
		writeFileSync(dbPath, 'placeholder');

		let clock = 1_000_000;
		let localTxid = '0000000000000010';
		let remoteTxid = '0000000000000010';
		let spawned = 0;
		let killed = 0;

		const controller = new ControlFollowController({
			dbPath,
			statusPath,
			configPath: join(dir, 'litestream.yml'),
			litestreamBin: '/bin/true',
			stallTimeoutMs: 10_000,
			now: () => clock,
			readLocalTxid: () => localTxid,
			readRemoteTxid: async () => ({ txid: remoteTxid, updatedAtMs: clock }),
			spawnFollow: () => {
				spawned += 1;
				let resolveExit!: (code: number) => void;
				const exited = new Promise<number>((r) => {
					resolveExit = r;
				});
				return {
					pid: 1000 + spawned,
					kill: () => {
						killed += 1;
						resolveExit(137);
					},
					exited,
				};
			},
			log: () => undefined,
		});

		// Tick 1: caught up -> lagSeconds = 0, restored = true.
		const s1 = await controller.tick();
		expect(s1.restored).toBe(true);
		expect(s1.caughtUp).toBe(true);
		expect(s1.lagSeconds).toBe(0);
		expect(s1.position).toBe(localTxid);
		expect(spawned).toBe(1);

		const onDisk = JSON.parse(readFileSync(statusPath, 'utf8')) as ReplicaStatusFile;
		expect(onDisk.position).toBe(localTxid);

		// Remote advances; local stalls at 0x10.
		remoteTxid = '0000000000000015';
		clock += 2_000;
		const s2 = await controller.tick();
		expect(s2.caughtUp).toBe(false);
		expect(killed).toBe(0);

		// 9 seconds later: still under 10s stall threshold.
		clock += 9_000;
		await controller.tick();
		expect(killed).toBe(0);

		// 10+ seconds stalled -> watchdog kills and restarts follower.
		clock += 2_000;
		await controller.tick();
		expect(killed).toBe(1);
		expect(controller.restarts).toBe(1);
		expect(spawned).toBe(2);

		await controller.stop();
	});

	test('renders sandboxed yoal-control-follow.service unit ordered before control plane', () => {
		const unit = controlFollowUnit();
		expect(CONTROL_FOLLOW_UNIT).toBe('yoal-control-follow.service');
		expect(unit).toContain('Before=yoal-control-plane.service');
		expect(unit).toContain('ExecStart=/opt/yoal/current/runtime/bun /opt/yoal/current/repo/scripts/control-follow.ts');
		expect(unit).toContain('User=yoal');
	});
});
