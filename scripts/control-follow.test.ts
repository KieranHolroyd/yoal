import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlFollowController, parseTxidHex, type ReplicaStatusFile } from './control-follow.ts';
import { CONTROL_FOLLOW_UNIT, controlFollowUnit } from './systemd/control-follow.ts';
import { DEFAULT_CONTROL_PLANE_PATHS } from './systemd/control-plane.ts';
import { controlFollowLitestream } from './release/litestream-lineage.ts';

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

	test('the unit no longer pins the 0.3 config; it tells the follower where the release and configs live (D304)', () => {
		const unit = controlFollowUnit();
		expect(unit).not.toContain('YOAL_LITESTREAM_CONFIG');
		expect(unit).not.toContain('/etc/yoal/litestream.yml');
		expect(unit).toContain('Environment=YOAL_OPT_DIR=/opt/yoal');
		expect(unit).toContain('Environment=YOAL_ETC_DIR=/etc/yoal');
		// Sandboxing is unchanged: read-only system, writes only under the data directory.
		expect(unit).toContain('ProtectSystem=strict');
		expect(unit).toContain('ReadWritePaths=/var/lib/yoal');
		expect(unit).toContain('CapabilityBoundingSet=\n');
		const custom = controlFollowUnit({ ...DEFAULT_CONTROL_PLANE_PATHS, optDir: '/srv/yoal', envFile: '/srv/etc/yoal.env' });
		expect(custom).toContain('Environment=YOAL_OPT_DIR=/srv/yoal');
		expect(custom).toContain('Environment=YOAL_ETC_DIR=/srv/etc');
	});
});

describe('the follower picks the Litestream lineage (H41, D304)', () => {
	const files = (...paths: string[]) => {
		const present = new Set(paths);
		return (path: string) => present.has(path);
	};

	test('0.5: the release binary and litestream-v5.yml when both exist', () => {
		expect(
			controlFollowLitestream({
				exists: files('/opt/yoal/current/litestream/litestream', '/etc/yoal/litestream-v5.yml', '/usr/local/bin/litestream', '/etc/yoal/litestream.yml'),
			}),
		).toEqual({ bin: '/opt/yoal/current/litestream/litestream', config: '/etc/yoal/litestream-v5.yml', lineage: '0.5' });
	});

	test('0.3 only when a 0.5 file is absent, never a mix of the two', () => {
		// The binary without its config (or the reverse) is not the 0.5 lineage.
		expect(controlFollowLitestream({ exists: files('/opt/yoal/current/litestream/litestream', '/etc/yoal/litestream.yml') })).toEqual({
			bin: '/usr/local/bin/litestream',
			config: '/etc/yoal/litestream.yml',
			lineage: '0.3',
		});
		expect(controlFollowLitestream({ exists: files('/etc/yoal/litestream-v5.yml', '/opt/yoal/current/bin/litestream') })).toEqual({
			bin: '/opt/yoal/current/bin/litestream',
			config: '/etc/yoal/litestream.yml',
			lineage: '0.3',
		});
	});

	test('custom directories and explicit overrides', () => {
		expect(
			controlFollowLitestream({ optDir: '/srv/yoal/', etcDir: '/srv/etc', exists: files('/srv/yoal/current/litestream/litestream', '/srv/etc/litestream-v5.yml') }),
		).toEqual({ bin: '/srv/yoal/current/litestream/litestream', config: '/srv/etc/litestream-v5.yml', lineage: '0.5' });
		expect(
			controlFollowLitestream({
				env: { YOAL_LITESTREAM_BIN: '/x/litestream', YOAL_LITESTREAM_CONFIG: '/x/l.yml' },
				exists: files('/opt/yoal/current/litestream/litestream', '/etc/yoal/litestream-v5.yml'),
			}),
		).toEqual({ bin: '/x/litestream', config: '/x/l.yml', lineage: '0.5' });
	});
});
