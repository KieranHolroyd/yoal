import { databaseEngineRegistry, type DatabaseEngine } from './database.ts';

/**
 * The tabs of a database's Connect panel (D410). Every tab is filled from one revealed credential
 * (owner or named), so what a person copies is exactly what an attached app would receive. Pure
 * and client-safe: the dashboard builds the tabs in the browser from the audited reveal, and the
 * password never round-trips through page data.
 */
export type DatabaseConnectTabId = 'cli' | 'uri' | 'env' | 'bun' | 'node' | 'python' | 'go';

export interface DatabaseConnectTab {
	id: DatabaseConnectTabId;
	/** Tab label: `psql`, `URI`, `.env`, `Bun`… */
	label: string;
	/** Code block caption (a file name or `shell`). */
	file: string;
	code: string;
}

export interface DatabaseConnectInput {
	engine: DatabaseEngine;
	/** The connection URL with the real password, as the reveal returns it. */
	url: string;
	/** Pooled URL (Postgres with the pooler on); `.env` lists it as `<PREFIX>_POOL_URL`. */
	poolerUrl?: string | null;
	/** Env prefix an attached app would get; defaults to the engine's. */
	envPrefix?: string;
	/** PEM CA when TLS is on; `.env` notes `<PREFIX>_CA_CERT`. */
	caPem?: string | null;
}

interface UrlParts {
	host: string;
	port: string;
	user: string;
	password: string;
	database: string;
	query: URLSearchParams;
}

function parts(url: string): UrlParts {
	const parsed = new URL(url);
	return {
		host: parsed.hostname,
		port: parsed.port,
		user: decodeURIComponent(parsed.username),
		password: decodeURIComponent(parsed.password),
		database: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
		query: parsed.searchParams,
	};
}

/** Quote a value for a dotenv file: double quotes, with `\`, `"` and `$` escaped. */
export function dotenvQuote(value: string): string {
	return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\$/g, '\\$')}"`;
}

/** Quote a value for a POSIX shell: single quotes, with embedded `'` closed and reopened. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'"'"'`)}'`;
}

const CLI_LABEL: Record<DatabaseEngine, string> = {
	postgres: 'psql',
	mysql: 'mysql',
	mariadb: 'mariadb',
	mongodb: 'mongosh',
	valkey: 'valkey-cli',
	redis: 'redis-cli',
	clickhouse: 'curl',
};

/** The env block an attached app would see for this credential (subset that the URL determines). */
function envBlock(input: DatabaseConnectInput, p: UrlParts, prefix: string): string {
	const lines = [
		`${prefix}_URL=${dotenvQuote(input.url)}`,
		`${prefix}_HOST=${dotenvQuote(p.host)}`,
		`${prefix}_PORT=${dotenvQuote(p.port)}`,
		`${prefix}_USER=${dotenvQuote(p.user)}`,
		`${prefix}_PASSWORD=${dotenvQuote(p.password)}`,
		`${prefix}_NAME=${dotenvQuote(p.database)}`,
	];
	if (input.engine === 'mongodb') lines.push(`${prefix}_URI=${dotenvQuote(input.url)}`);
	if (input.poolerUrl) lines.push(`${prefix}_POOL_URL=${dotenvQuote(input.poolerUrl)}`);
	const sslmode = p.query.get('sslmode');
	if (sslmode) lines.push(`${prefix}_SSL_MODE=${dotenvQuote(sslmode)}`);
	if (input.caPem) lines.push(`# ${prefix}_CA_CERT holds the PEM CA certificate (Connection → CA certificate).`);
	return `# Secret: keep this file out of git.\n${lines.join('\n')}`;
}

function cliSnippet(engine: DatabaseEngine, url: string, p: UrlParts): string {
	switch (engine) {
		case 'postgres':
			return `psql ${shellQuote(url)}`;
		case 'mysql':
		case 'mariadb':
			return `${engine} -h ${p.host} -P ${p.port} -u ${shellQuote(p.user)} -p${shellQuote(p.password)} ${shellQuote(p.database)}`;
		case 'mongodb':
			return `mongosh ${shellQuote(url)}`;
		case 'valkey':
		case 'redis':
			return `${engine === 'valkey' ? 'valkey-cli' : 'redis-cli'} -u ${shellQuote(url)}`;
		case 'clickhouse': {
			const base = `http://${p.host}:${p.port}/?database=${encodeURIComponent(p.database)}`;
			return `curl --user ${shellQuote(`${p.user}:${p.password}`)} ${shellQuote(base)} --data-binary 'SELECT version()'`;
		}
	}
}

function bunSnippet(engine: DatabaseEngine, prefix: string): string {
	switch (engine) {
		case 'postgres':
			return `import { SQL } from 'bun';\n\n// Bun's built-in Postgres client reads ${prefix}_URL.\nexport const sql = new SQL(process.env.${prefix}_URL!);\nconst [row] = await sql\`select version()\`;`;
		case 'mysql':
		case 'mariadb':
			return `import { SQL } from 'bun';\n\n// Bun's built-in SQL client speaks MySQL too.\nexport const sql = new SQL(process.env.${prefix}_URL!);\nconst [row] = await sql\`select version()\`;`;
		case 'valkey':
		case 'redis':
			return `import { RedisClient } from 'bun';\n\n// Bun's built-in Redis client works with ${engine === 'valkey' ? 'Valkey' : 'Redis'}.\nexport const redis = new RedisClient(process.env.${prefix}_URL!);\nawait redis.set('hello', 'world');`;
		case 'mongodb':
			return `import { MongoClient } from 'mongodb';\n\nconst client = new MongoClient(process.env.${prefix}_URI!);\nexport const db = client.db();`;
		case 'clickhouse':
			return `import { createClient } from '@clickhouse/client';\n\nexport const clickhouse = createClient({ url: process.env.${prefix}_URL });`;
	}
}

function nodeSnippet(engine: DatabaseEngine, prefix: string, caPem: boolean): string {
	switch (engine) {
		case 'postgres':
			return `import fs from 'node:fs';\nimport pg from 'pg';\n\nexport const pool = new pg.Pool({\n  connectionString: process.env.${prefix}_URL,\n${caPem ? `  ssl: { ca: fs.readFileSync(process.env.${prefix}_CA_CERT || 'ca.pem') },\n` : ''}});`;
		case 'mysql':
		case 'mariadb':
			return `import mysql from 'mysql2/promise';\n\nexport const pool = mysql.createPool(process.env.${prefix}_URL!);`;
		case 'mongodb':
			return `import { MongoClient } from 'mongodb';\n\nconst client = new MongoClient(process.env.${prefix}_URI!);\nexport const db = client.db();`;
		case 'valkey':
		case 'redis':
			return `import Redis from 'ioredis';\n\nexport const redis = new Redis(process.env.${prefix}_URL!);`;
		case 'clickhouse':
			return `import { createClient } from '@clickhouse/client';\n\nexport const clickhouse = createClient({ url: process.env.${prefix}_URL });`;
	}
}

function pythonSnippet(engine: DatabaseEngine, prefix: string): string {
	switch (engine) {
		case 'postgres':
			return `import os\nimport psycopg  # pip install "psycopg[binary]"\n\nconn = psycopg.connect(os.environ["${prefix}_URL"])`;
		case 'mysql':
		case 'mariadb':
			return `import os\nimport pymysql  # pip install pymysql\n\nconn = pymysql.connect(\n    host=os.environ["${prefix}_HOST"],\n    port=int(os.environ["${prefix}_PORT"]),\n    user=os.environ["${prefix}_USER"],\n    password=os.environ["${prefix}_PASSWORD"],\n    database=os.environ["${prefix}_NAME"],\n)`;
		case 'mongodb':
			return `import os\nfrom pymongo import MongoClient\n\nclient = MongoClient(os.environ["${prefix}_URI"])\ndb = client.get_default_database()`;
		case 'valkey':
		case 'redis':
			return `import os\nimport redis\n\nr = redis.from_url(os.environ["${prefix}_URL"])`;
		case 'clickhouse':
			return `import os\nimport clickhouse_connect\n\nclient = clickhouse_connect.get_client(dsn=os.environ["${prefix}_URL"])`;
	}
}

function goSnippet(engine: DatabaseEngine, prefix: string): string {
	switch (engine) {
		case 'postgres':
			return `// github.com/jackc/pgx/v5/pgxpool\npool, err := pgxpool.New(ctx, os.Getenv("${prefix}_URL"))\nif err != nil {\n\tlog.Fatal(err)\n}`;
		case 'mysql':
		case 'mariadb':
			return `// github.com/go-sql-driver/mysql takes a DSN, not a URL\ndsn := fmt.Sprintf("%s:%s@tcp(%s:%s)/%s?parseTime=true",\n\tos.Getenv("${prefix}_USER"), os.Getenv("${prefix}_PASSWORD"),\n\tos.Getenv("${prefix}_HOST"), os.Getenv("${prefix}_PORT"), os.Getenv("${prefix}_NAME"))\ndb, err := sql.Open("mysql", dsn)`;
		case 'mongodb':
			return `// go.mongodb.org/mongo-driver/v2/mongo\nclient, err := mongo.Connect(options.Client().ApplyURI(os.Getenv("${prefix}_URI")))`;
		case 'valkey':
		case 'redis':
			return `// github.com/redis/go-redis/v9\nopt, err := redis.ParseURL(os.Getenv("${prefix}_URL"))\nif err != nil {\n\tlog.Fatal(err)\n}\nrdb := redis.NewClient(opt)`;
		case 'clickhouse':
			return `// github.com/ClickHouse/clickhouse-go/v2\nconn, err := clickhouse.Open(&clickhouse.Options{\n\tProtocol: clickhouse.HTTP,\n\tAddr:     []string{os.Getenv("${prefix}_HOST") + ":" + os.Getenv("${prefix}_PORT")},\n\tAuth: clickhouse.Auth{\n\t\tDatabase: os.Getenv("${prefix}_NAME"),\n\t\tUsername: os.Getenv("${prefix}_USER"),\n\t\tPassword: os.Getenv("${prefix}_PASSWORD"),\n\t},\n})`;
	}
}

/** The Connect tabs for one credential, in the order people reach for them. */
export function databaseConnectTabs(input: DatabaseConnectInput): DatabaseConnectTab[] {
	const prefix = input.envPrefix ?? databaseEngineRegistry[input.engine].defaultEnvPrefix;
	const p = parts(input.url);
	const tabs: DatabaseConnectTab[] = [
		{ id: 'cli', label: CLI_LABEL[input.engine], file: 'shell', code: cliSnippet(input.engine, input.url, p) },
		{ id: 'uri', label: 'URI', file: 'connection string', code: input.url },
		{ id: 'env', label: '.env', file: '.env', code: envBlock(input, p, prefix) },
		{ id: 'bun', label: 'Bun', file: 'db.ts', code: bunSnippet(input.engine, prefix) },
		{ id: 'node', label: 'Node', file: 'db.ts', code: nodeSnippet(input.engine, prefix, Boolean(input.caPem)) },
		{ id: 'python', label: 'Python', file: 'db.py', code: pythonSnippet(input.engine, prefix) },
		{ id: 'go', label: 'Go', file: 'main.go', code: goSnippet(input.engine, prefix) },
	];
	return tabs;
}
