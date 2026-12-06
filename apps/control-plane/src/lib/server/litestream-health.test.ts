import { describe, expect, test } from 'bun:test';
import {
	litestreamLineage,
	parseLitestreamUnit,
	replicationFrom03,
	replicationFrom05
} from './litestream-health.js';

const now = Date.parse('2026-12-06T16:20:00Z');
const db = '/var/lib/yoal/data/yoal.db';
const ltx = (...files: Array<[string, string]>) =>
	JSON.stringify(
		files.map(([max_txid, timestamp]) => ({
			level: 0,
			min_txid: max_txid,
			max_txid,
			size: 1,
			timestamp
		}))
	);
const status = (local: string) =>
	JSON.stringify([{ database: db, status: 'ok', local_txid: local, wal_size: '4.8 MB' }]);

describe('which Litestream replicates the platform database', () => {
	test('reads the installed unit, as restore.sh does', () => {
		expect(
			parseLitestreamUnit(
				'[Service]\nExecStart=/opt/yoal/current/litestream/litestream replicate -config /etc/yoal/litestream-v5.yml\n'
			)
		).toEqual({
			bin: '/opt/yoal/current/litestream/litestream',
			config: '/etc/yoal/litestream-v5.yml'
		});
		expect(
			parseLitestreamUnit(
				'ExecStart=/usr/local/bin/litestream replicate -config /etc/yoal/litestream.yml'
			)
		).toEqual({
			bin: '/usr/local/bin/litestream',
			config: '/etc/yoal/litestream.yml'
		});
		expect(parseLitestreamUnit('[Service]\nType=simple\n')).toBeNull();
	});

	test('the bundled binary or a -v5 config is the 0.5 lineage', () => {
		expect(
			litestreamLineage('/opt/yoal/current/litestream/litestream', '/etc/yoal/litestream-v5.yml')
		).toBe('0.5');
		expect(litestreamLineage('/usr/local/bin/litestream', '/etc/yoal/litestream-v5.yml')).toBe(
			'0.5'
		);
		expect(litestreamLineage('/usr/local/bin/litestream', '/etc/yoal/litestream.yml')).toBe('0.3');
	});
});

describe('replica health', () => {
	test('0.5: an idle database whose replica holds its last transaction is current', () => {
		const health = replicationFrom05({
			ltx: ltx(
				['0000000000055229', '2026-12-06T15:51:12Z'],
				['000000000005522a', '2026-12-06T15:51:15Z']
			),
			status: status('000000000005522a'),
			databasePath: db,
			now
		});
		expect(health).toEqual({
			ok: true,
			latestAt: '2026-12-06T15:51:15.000Z',
			lagSeconds: 0,
			generations: 1
		});
	});

	test('0.5: a replica behind the local database lags by its newest file', () => {
		const health = replicationFrom05({
			ltx: ltx(['000000000005522a', '2026-12-06T16:10:00Z']),
			status: status('0000000000055300'),
			databasePath: db,
			now
		});
		expect(health).toMatchObject({ ok: true, lagSeconds: 600 });
		// Without the local position, the newest file's age is all there is.
		expect(
			replicationFrom05({
				ltx: ltx(['000000000005522a', '2026-12-06T16:10:00Z']),
				status: null,
				databasePath: db,
				now
			})
		).toMatchObject({ ok: true, lagSeconds: 600 });
	});

	test('0.5: an empty replica or a failed listing is not ok', () => {
		expect(
			replicationFrom05({ ltx: '[]', status: status('01'), databasePath: db, now })
		).toMatchObject({
			ok: false,
			error: 'No backups in R2 yet.'
		});
		expect(replicationFrom05({ ltx: null, status: null, databasePath: db, now })).toMatchObject({
			ok: false,
			error: 'Litestream could not list the replica in R2.'
		});
	});

	test('0.3: the newest generation end', () => {
		const stdout =
			'name  generation        lag         start                 end\n' +
			's3    6425b3b14e3e4587  169h34m31s  2026-11-21T17:03:53Z  2026-11-29T14:41:14Z\n';
		expect(replicationFrom03(stdout, Date.parse('2026-11-29T14:42:14Z'))).toEqual({
			ok: true,
			latestAt: '2026-11-29T14:41:14.000Z',
			lagSeconds: 60,
			generations: 1
		});
		expect(replicationFrom03('name generation lag start end\n', now)).toMatchObject({ ok: false });
	});
});
