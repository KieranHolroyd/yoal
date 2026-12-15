import { describe, expect, test } from 'bun:test';
import { databaseConnectTabs, dotenvQuote, shellQuote } from './database-connect.ts';

describe('databaseConnectTabs (D410)', () => {
	test('Postgres tabs carry the revealed URL and the env an attached app gets', () => {
		const url = 'postgres://app_user:p%40ss%27w%24rd@127.0.0.1:15432/shop?sslmode=require';
		const tabs = databaseConnectTabs({ engine: 'postgres', url, poolerUrl: 'postgres://x:y@127.0.0.1:16432/shop' });
		expect(tabs.map((tab) => tab.id)).toEqual(['cli', 'uri', 'env', 'bun', 'node', 'python', 'go']);
		const by = Object.fromEntries(tabs.map((tab) => [tab.id, tab]));
		expect(by.cli!.label).toBe('psql');
		expect(by.cli!.code).toBe(`psql 'postgres://app_user:p%40ss%27w%24rd@127.0.0.1:15432/shop?sslmode=require'`);
		expect(by.uri!.code).toBe(url);
		expect(by.env!.code).toContain('DATABASE_PASSWORD="p@ss\'w\\$rd"');
		expect(by.env!.code).toContain('DATABASE_PORT="15432"');
		expect(by.env!.code).toContain('DATABASE_SSL_MODE="require"');
		expect(by.env!.code).toContain('DATABASE_POOL_URL=');
		expect(by.bun!.code).toContain("import { SQL } from 'bun'");
		expect(by.go!.code).toContain('pgxpool');
	});

	test('MySQL CLI splits the URL and Python reads the parts', () => {
		const tabs = databaseConnectTabs({ engine: 'mysql', url: 'mysql://u:pw@127.0.0.1:13306/app' });
		const cli = tabs.find((tab) => tab.id === 'cli')!;
		expect(cli.code).toBe("mysql -h 127.0.0.1 -P 13306 -u 'u' -p'pw' 'app'");
		expect(tabs.find((tab) => tab.id === 'python')!.code).toContain('DATABASE_HOST');
	});

	test('MongoDB .env also sets the URI; custom prefix is honoured', () => {
		const tabs = databaseConnectTabs({ engine: 'mongodb', url: 'mongodb://u:pw@127.0.0.1:27017/app?authSource=admin', envPrefix: 'MONGO' });
		const env = tabs.find((tab) => tab.id === 'env')!.code;
		expect(env).toContain('MONGO_URI="mongodb://u:pw@127.0.0.1:27017/app?authSource=admin"');
		expect(tabs.find((tab) => tab.id === 'cli')!.label).toBe('mongosh');
	});

	test('Valkey uses Bun’s Redis client and ClickHouse curl gets the database as a query', () => {
		const valkey = databaseConnectTabs({ engine: 'valkey', url: 'redis://u:pw@127.0.0.1:16379/0' });
		expect(valkey.find((tab) => tab.id === 'bun')!.code).toContain('RedisClient');
		const ch = databaseConnectTabs({ engine: 'clickhouse', url: 'http://u:pw@127.0.0.1:18123/logs' });
		expect(ch.find((tab) => tab.id === 'cli')!.code).toContain("'http://127.0.0.1:18123/?database=logs'");
	});

	test('quoting', () => {
		expect(shellQuote("a'b")).toBe(`'a'"'"'b'`);
		expect(dotenvQuote('a"$b\\')).toBe('"a\\"\\$b\\\\"');
	});
});
