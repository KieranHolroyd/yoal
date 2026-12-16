/**
 * Types for a Yoal function's `env` (D334): one declaration per binding kind in
 * `functionBindingTypes` (packages/contracts/src/function.ts). `types/contract.ts` fails the type
 * check when a binding kind is added to the contract without a type here.
 *
 * Everything lives in the `Yoal` namespace so the file can sit next to
 * `@cloudflare/workers-types` without clashing. The shapes follow the Workers APIs that the
 * binding services in `src/` implement (workerd's KV, D1, R2 and queue protocols), limited to what
 * Yoal serves: R2 is single-part only, D1 has no sessions, and Workers AI is replaced by Yoal's
 * AI gateway (`env.AI.run`).
 *
 * It is a global script (no imports or exports) so `yoal function init` and `yoal function types`
 * can copy it into a project as `yoal-env.d.ts`. It needs only the web platform's `Request`,
 * `Response`, `Headers` and streams (TypeScript's `WebWorker` lib, or Bun's types).
 */

declare namespace Yoal {
	// ------------------------------------------------------------------ handlers

	interface ExecutionContext {
		waitUntil(promise: Promise<unknown>): void;
		passThroughOnException(): void;
	}

	interface ScheduledController {
		/** When the occurrence was due, in epoch milliseconds. */
		readonly scheduledTime: number;
		/** The cron expression from `triggers.crons` that fired. */
		readonly cron: string;
		noRetry(): void;
	}

	interface ExportedHandler<Env = unknown, QueueBody = unknown> {
		fetch?(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response>;
		scheduled?(controller: ScheduledController, env: Env, ctx: ExecutionContext): void | Promise<void>;
		queue?(batch: MessageBatch<QueueBody>, env: Env, ctx: ExecutionContext): void | Promise<void>;
	}

	// ------------------------------------------------------------------ text / json / secret

	/** `vars` entries that are strings, and secrets: plain strings at runtime. */
	type Text = string;
	/** `vars` entries that are not strings arrive parsed. */
	type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

	// ------------------------------------------------------------------ service / app / assets

	/** A service, app or assets binding: an HTTP endpoint inside the same host or on the node. */
	interface Fetcher {
		fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
	}

	/**
	 * A service binding to a named entrypoint of this bundle, with its RPC methods.
	 * `Service<MyEntrypoint>` makes every method async, as RPC is.
	 */
	type Service<T = unknown> = Fetcher & {
		[K in keyof T]: T[K] extends (...args: infer A) => infer R ? (...args: A) => Promise<Awaited<R>> : never;
	};

	// ------------------------------------------------------------------ KV

	interface KVNamespaceGetOptions<Type> {
		type: Type;
		cacheTtl?: number;
	}

	interface KVNamespacePutOptions {
		/** Absolute expiry, seconds since the epoch. */
		expiration?: number;
		/** Expiry in seconds from now (at least 60). */
		expirationTtl?: number;
		metadata?: unknown;
	}

	interface KVNamespaceListOptions {
		prefix?: string | null;
		limit?: number;
		cursor?: string | null;
	}

	interface KVNamespaceListKey<Metadata> {
		name: string;
		expiration?: number;
		metadata?: Metadata;
	}

	type KVNamespaceListResult<Metadata> =
		| { list_complete: false; keys: KVNamespaceListKey<Metadata>[]; cursor: string; cacheStatus: string | null }
		| { list_complete: true; keys: KVNamespaceListKey<Metadata>[]; cacheStatus: string | null };

	interface KVNamespaceGetWithMetadataResult<Value, Metadata> {
		value: Value | null;
		metadata: Metadata | null;
		cacheStatus: string | null;
	}

	/** One namespace per binding, on the function's node; strongly consistent there. */
	interface KVNamespace<Key extends string = string> {
		get(key: Key, options?: Partial<KVNamespaceGetOptions<undefined>>): Promise<string | null>;
		get(key: Key, type: 'text'): Promise<string | null>;
		get<T = unknown>(key: Key, type: 'json'): Promise<T | null>;
		get(key: Key, type: 'arrayBuffer'): Promise<ArrayBuffer | null>;
		get(key: Key, type: 'stream'): Promise<ReadableStream | null>;
		get(key: Key, options: KVNamespaceGetOptions<'text'>): Promise<string | null>;
		get<T = unknown>(key: Key, options: KVNamespaceGetOptions<'json'>): Promise<T | null>;
		get(key: Key, options: KVNamespaceGetOptions<'arrayBuffer'>): Promise<ArrayBuffer | null>;
		get(key: Key, options: KVNamespaceGetOptions<'stream'>): Promise<ReadableStream | null>;
		/** Bulk read (up to 100 keys): a map of key to value, null when missing. */
		get(keys: Key[], type?: 'text'): Promise<Map<string, string | null>>;
		get<T = unknown>(keys: Key[], type: 'json'): Promise<Map<string, T | null>>;

		getWithMetadata<Metadata = unknown>(
			key: Key,
			type?: 'text',
		): Promise<KVNamespaceGetWithMetadataResult<string, Metadata>>;
		getWithMetadata<T = unknown, Metadata = unknown>(
			key: Key,
			type: 'json',
		): Promise<KVNamespaceGetWithMetadataResult<T, Metadata>>;
		getWithMetadata<Metadata = unknown>(
			key: Key,
			type: 'arrayBuffer',
		): Promise<KVNamespaceGetWithMetadataResult<ArrayBuffer, Metadata>>;
		getWithMetadata<Metadata = unknown>(
			key: Key,
			type: 'stream',
		): Promise<KVNamespaceGetWithMetadataResult<ReadableStream, Metadata>>;

		put(
			key: Key,
			value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
			options?: KVNamespacePutOptions,
		): Promise<void>;
		delete(key: Key): Promise<void>;
		list<Metadata = unknown>(options?: KVNamespaceListOptions): Promise<KVNamespaceListResult<Metadata>>;
	}

	// ------------------------------------------------------------------ D1

	interface D1Meta {
		duration: number;
		size_after: number;
		rows_read: number;
		rows_written: number;
		last_row_id: number;
		changed_db: boolean;
		changes: number;
		[key: string]: unknown;
	}

	interface D1Result<T = Record<string, unknown>> {
		results: T[];
		success: true;
		meta: D1Meta;
	}

	interface D1ExecResult {
		count: number;
		duration: number;
	}

	interface D1PreparedStatement {
		bind(...values: unknown[]): D1PreparedStatement;
		first<T = unknown>(column: string): Promise<T | null>;
		first<T = Record<string, unknown>>(): Promise<T | null>;
		run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
		all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
		raw<T = unknown[]>(options: { columnNames: true }): Promise<[string[], ...T[]]>;
		raw<T = unknown[]>(options?: { columnNames?: false }): Promise<T[]>;
	}

	/** A SQLite database on the function's node (Durable Object storage underneath). */
	interface D1Database {
		prepare(query: string): D1PreparedStatement;
		batch<T = Record<string, unknown>>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]>;
		exec(query: string): Promise<D1ExecResult>;
	}

	// ------------------------------------------------------------------ R2

	interface R2HTTPMetadata {
		contentType?: string;
		contentLanguage?: string;
		contentDisposition?: string;
		contentEncoding?: string;
		cacheControl?: string;
		cacheExpiry?: Date;
	}

	interface R2Checksums {
		readonly md5?: ArrayBuffer;
		readonly sha1?: ArrayBuffer;
		readonly sha256?: ArrayBuffer;
		readonly sha384?: ArrayBuffer;
		readonly sha512?: ArrayBuffer;
	}

	type R2Range = { offset: number; length?: number } | { offset?: number; length: number } | { suffix: number };

	interface R2Conditional {
		etagMatches?: string;
		etagDoesNotMatch?: string;
		uploadedBefore?: Date;
		uploadedAfter?: Date;
	}

	interface R2Object {
		readonly key: string;
		readonly version: string;
		readonly size: number;
		readonly etag: string;
		readonly httpEtag: string;
		readonly checksums: R2Checksums;
		readonly uploaded: Date;
		readonly httpMetadata?: R2HTTPMetadata;
		readonly customMetadata?: Record<string, string>;
		readonly range?: R2Range;
		readonly storageClass: string;
		writeHttpMetadata(headers: Headers): void;
	}

	interface R2ObjectBody extends R2Object {
		readonly body: ReadableStream;
		readonly bodyUsed: boolean;
		arrayBuffer(): Promise<ArrayBuffer>;
		text(): Promise<string>;
		json<T = unknown>(): Promise<T>;
		blob(): Promise<Blob>;
	}

	interface R2GetOptions {
		onlyIf?: R2Conditional | Headers;
		range?: R2Range | Headers;
	}

	interface R2PutOptions {
		onlyIf?: R2Conditional | Headers;
		httpMetadata?: R2HTTPMetadata | Headers;
		customMetadata?: Record<string, string>;
		md5?: ArrayBuffer | string;
		sha1?: ArrayBuffer | string;
		sha256?: ArrayBuffer | string;
		sha384?: ArrayBuffer | string;
		sha512?: ArrayBuffer | string;
	}

	interface R2ListOptions {
		limit?: number;
		prefix?: string;
		cursor?: string;
		delimiter?: string;
		startAfter?: string;
		include?: Array<'httpMetadata' | 'customMetadata'>;
	}

	type R2Objects = {
		objects: R2Object[];
		delimitedPrefixes: string[];
	} & ({ truncated: true; cursor: string } | { truncated: false });

	/** A bucket on an attached RustFS storage instance. Single-part objects only. */
	interface R2Bucket {
		head(key: string): Promise<R2Object | null>;
		get(key: string, options: R2GetOptions & { onlyIf: R2Conditional | Headers }): Promise<R2ObjectBody | R2Object | null>;
		get(key: string, options?: R2GetOptions): Promise<R2ObjectBody | null>;
		put(
			key: string,
			value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob,
			options?: R2PutOptions,
		): Promise<R2Object | null>;
		delete(keys: string | string[]): Promise<void>;
		list(options?: R2ListOptions): Promise<R2Objects>;
	}

	// ------------------------------------------------------------------ Durable Objects

	interface DurableObjectId {
		toString(): string;
		equals(other: DurableObjectId): boolean;
		readonly name?: string;
	}

	type DurableObjectStub<T = unknown> = Service<T> & {
		readonly id: DurableObjectId;
		readonly name?: string;
	};

	interface DurableObjectNamespace<T = unknown> {
		idFromName(name: string): DurableObjectId;
		idFromString(id: string): DurableObjectId;
		newUniqueId(options?: { jurisdiction?: string }): DurableObjectId;
		get(id: DurableObjectId, options?: { locationHint?: string }): DurableObjectStub<T>;
		getByName(name: string, options?: { locationHint?: string }): DurableObjectStub<T>;
	}

	interface SqlStorageCursor<T extends Record<string, unknown>> extends Iterable<T> {
		next(): { done?: false; value: T } | { done: true; value?: never };
		toArray(): T[];
		one(): T;
		raw<U extends unknown[] = unknown[]>(): IterableIterator<U>;
		readonly columnNames: string[];
		readonly rowsRead: number;
		readonly rowsWritten: number;
	}

	interface SqlStorage {
		exec<T extends Record<string, unknown> = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T>;
		readonly databaseSize: number;
	}

	interface DurableObjectListOptions {
		start?: string;
		startAfter?: string;
		end?: string;
		prefix?: string;
		reverse?: boolean;
		limit?: number;
	}

	interface DurableObjectStorage {
		get<T = unknown>(key: string): Promise<T | undefined>;
		get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
		put<T>(key: string, value: T): Promise<void>;
		put<T>(entries: Record<string, T>): Promise<void>;
		delete(key: string): Promise<boolean>;
		delete(keys: string[]): Promise<number>;
		deleteAll(): Promise<void>;
		list<T = unknown>(options?: DurableObjectListOptions): Promise<Map<string, T>>;
		transaction<T>(closure: (txn: DurableObjectStorage) => Promise<T>): Promise<T>;
		transactionSync<T>(closure: () => T): T;
		getAlarm(): Promise<number | null>;
		setAlarm(scheduledTime: number | Date): Promise<void>;
		deleteAlarm(): Promise<void>;
		readonly sql: SqlStorage;
	}

	interface DurableObjectState {
		readonly id: DurableObjectId;
		readonly storage: DurableObjectStorage;
		waitUntil(promise: Promise<unknown>): void;
		blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
		acceptWebSocket(ws: WebSocket, tags?: string[]): void;
		getWebSockets(tag?: string): WebSocket[];
	}

	// ------------------------------------------------------------------ Hyperdrive

	/** A direct connection to an attached PostgreSQL database; pass it to your Postgres driver. */
	interface Hyperdrive {
		readonly connectionString: string;
		readonly host: string;
		readonly port: number;
		readonly user: string;
		readonly password: string;
		readonly database: string;
	}

	// ------------------------------------------------------------------ Analytics Engine

	interface AnalyticsEngineDataPoint {
		indexes?: Array<ArrayBuffer | string | null>;
		doubles?: number[];
		blobs?: Array<ArrayBuffer | string | null>;
	}

	/** Events go to the node's telemetry batch and land in the usage dashboards. */
	interface AnalyticsEngineDataset {
		writeDataPoint(event?: AnalyticsEngineDataPoint): void;
	}

	// ------------------------------------------------------------------ Queues

	type QueueContentType = 'text' | 'bytes' | 'json' | 'v8';

	interface QueueSendOptions {
		contentType?: QueueContentType;
		delaySeconds?: number;
	}

	interface MessageSendRequest<Body = unknown> {
		body: Body;
		contentType?: QueueContentType;
		delaySeconds?: number;
	}

	/** A producer for a JetStream-backed queue on the project's managed broker. */
	interface Queue<Body = unknown> {
		send(message: Body, options?: QueueSendOptions): Promise<void>;
		sendBatch(messages: Iterable<MessageSendRequest<Body>>, options?: { delaySeconds?: number }): Promise<void>;
	}

	interface QueueRetryOptions {
		delaySeconds?: number;
	}

	interface Message<Body = unknown> {
		readonly id: string;
		readonly timestamp: Date;
		readonly body: Body;
		readonly attempts: number;
		ack(): void;
		retry(options?: QueueRetryOptions): void;
	}

	interface MessageBatch<Body = unknown> {
		readonly queue: string;
		readonly messages: readonly Message<Body>[];
		ackAll(): void;
		retryAll(options?: QueueRetryOptions): void;
	}

	// ------------------------------------------------------------------ Auth (user pools)

	interface AuthUser {
		id: string;
		sub: string;
		email: string | null;
		emailVerified: boolean;
		name: string | null;
		/** Every claim of the verified access token. */
		claims: Record<string, unknown>;
	}

	/** An attached user pool. Verification is local: the pool's JWKS is bound at deploy time. */
	interface Auth {
		/** The signed-in user for a request's bearer access token, or null. */
		verify(request: Request | Headers | string): Promise<AuthUser | null>;
	}

	// ------------------------------------------------------------------ AI gateway

	interface AiChatMessage {
		role: 'system' | 'user' | 'assistant' | 'tool';
		content: string | Array<Record<string, unknown>>;
		[key: string]: unknown;
	}

	interface AiChatInput {
		messages: AiChatMessage[];
		max_tokens?: number;
		temperature?: number;
		stream?: false;
		[key: string]: unknown;
	}

	interface AiChatCompletion {
		id?: string;
		model: string;
		choices: Array<{
			index: number;
			message: { role: 'assistant'; content: string | null; [key: string]: unknown };
			finish_reason: string | null;
		}>;
		usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
		[key: string]: unknown;
	}

	interface AiEmbeddingInput {
		text: string | string[];
		[key: string]: unknown;
	}

	interface AiEmbeddingResult {
		data: Array<{ index: number; embedding: number[] }>;
		model: string;
		[key: string]: unknown;
	}

	interface AiRunOptions {
		/** Gateway path to call instead of the one picked from the input's shape. */
		endpoint?: string;
		task?: 'embed' | 'moderate' | 'read' | 'speak';
		/** Return the gateway's Response instead of parsed JSON. */
		raw?: boolean;
	}

	/** The project's attached AI gateway (OpenAI-compatible paths under the hood). */
	interface Ai {
		run(model: string, input: AiChatInput, options?: AiRunOptions & { raw?: false }): Promise<AiChatCompletion>;
		run(model: string, input: AiEmbeddingInput, options?: AiRunOptions & { raw?: false }): Promise<AiEmbeddingResult>;
		run(model: string, input: Record<string, unknown>, options: AiRunOptions & { raw: true }): Promise<Response>;
		run<T = unknown>(model: string, input?: Record<string, unknown>, options?: AiRunOptions): Promise<T>;
		/** Call a gateway path directly with the binding's credentials (default `/models`). */
		fetch(pathOrRequest?: string | Request, init?: RequestInit): Promise<Response>;
		models(): Promise<{ data: Array<{ id: string; [key: string]: unknown }>; [key: string]: unknown }>;
	}

	// ------------------------------------------------------------------ the binding map

	/**
	 * What each binding kind is on `env`, keyed by the manifest's `type`. `cache` adds nothing to
	 * `env`: it turns on `caches.default` for the function, so it maps to `never`.
	 */
	interface BindingTypes {
		text: Text;
		json: Json;
		secret: Text;
		service: Service;
		app: Fetcher;
		r2: R2Bucket;
		kv: KVNamespace;
		d1: D1Database;
		durable_object: DurableObjectNamespace;
		hyperdrive: Hyperdrive;
		analytics_engine: AnalyticsEngineDataset;
		queue: Queue;
		cache: never;
		assets: Fetcher;
		auth: Auth;
		ai: Ai;
	}

	type BindingType = keyof BindingTypes;

	interface BindingDeclaration {
		readonly name: string;
		readonly type: BindingType;
	}

	/**
	 * A typed `env` from a list of manifest bindings, e.g.
	 * `type Env = Yoal.EnvFrom<[{ name: 'CACHE'; type: 'kv' }, { name: 'DB'; type: 'd1' }]>`.
	 */
	type EnvFrom<Bindings extends readonly BindingDeclaration[]> = {
		[Binding in Bindings[number] as Binding['type'] extends 'cache' ? never : Binding['name']]: BindingTypes[Binding['type']];
	};
}
